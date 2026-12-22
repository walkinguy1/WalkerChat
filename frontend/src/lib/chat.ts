import type {
  ChatMessageEvent,
  ChatMessageRecord,
  DisplayMessage,
  AttachmentDescriptor,
  MessageEnvelope,
  ReactionEvent,
  ReactionPayload,
  ReactionTally,
  ReplyRef,
  StructuredMessagePayload,
} from '../types/chat';

/**
 * The membership epoch to stamp on outbound traffic for a chat.
 *
 * Direct chats have no epoch; sending one there would be refused by the server.
 */
export const groupEpochOf = (chat: {
  kind: 'room' | 'direct';
  membership_epoch: number;
}): number | undefined => (chat.kind === 'room' ? chat.membership_epoch : undefined);

/** A delayed decrypt may update the view only while its conversation is still active. */
export const belongsToActiveChat = (messageChatId: string, activeChatId: string | null): boolean =>
  activeChatId !== null && messageChatId === activeChatId;

/** How much of the quoted message travels with a reply. */
const REPLY_PREVIEW_LIMIT = 140;

export const buildReplyRef = (message: DisplayMessage): ReplyRef => ({
  message_id: message.id,
  sender_id: message.senderId,
  preview: (message.body || (message.attachment?.kind === 'image' ? 'Photo' : message.attachment ? 'Attachment' : '')).slice(
    0,
    REPLY_PREVIEW_LIMIT,
  ),
});

/**
 * Build the plaintext that goes inside the encrypted envelope.
 *
 * Text-only messages stay a bare string so messages written before attachments
 * existed still decrypt correctly.
 */
export const encodeMessagePayload = (
  caption: string,
  attachment?: AttachmentDescriptor,
  replyTo?: ReplyRef,
): string => {
  if (!attachment && !replyTo) {
    return caption;
  }

  return JSON.stringify({
    _wc: 1,
    caption,
    ...(attachment ? { attachment } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
  } satisfies StructuredMessagePayload);
};

/**
 * Build the plaintext for a reaction.
 *
 * It rides the same ciphertext path as a message, which is what keeps the
 * emoji and its target off the server. The cost is one stored row per
 * reaction — the server cannot distinguish it from any other message.
 */
export const encodeReactionPayload = (
  targetMessageId: string,
  emoji: string,
  action: 'add' | 'remove',
): string =>
  JSON.stringify({
    _wc: 1,
    kind: 'reaction',
    target_message_id: targetMessageId,
    emoji,
    action,
  } satisfies ReactionPayload);

export type DecodedPayload =
  | { kind: 'message'; body: string; attachment?: AttachmentDescriptor; replyTo?: ReplyRef }
  | {
      kind: 'reaction';
      targetMessageId: string;
      emoji: string;
      action: 'add' | 'remove';
    };

/**
 * Split decrypted plaintext back into its parts.
 *
 * The `_wc` marker keeps a user who literally types JSON from being parsed as
 * an envelope.
 */
export const decodeMessagePayload = (plaintext: string): DecodedPayload => {
  if (!plaintext.startsWith('{')) {
    return { kind: 'message', body: plaintext };
  }

  try {
    const parsed = JSON.parse(plaintext) as Partial<MessageEnvelope>;

    if (parsed._wc !== 1) {
      return { kind: 'message', body: plaintext };
    }

    if (parsed.kind === 'reaction') {
      const reaction = parsed as ReactionPayload;
      if (reaction.target_message_id && reaction.emoji) {
        return {
          kind: 'reaction',
          targetMessageId: reaction.target_message_id,
          emoji: reaction.emoji,
          action: reaction.action === 'remove' ? 'remove' : 'add',
        };
      }
      return { kind: 'message', body: plaintext };
    }

    const envelope = parsed as StructuredMessagePayload;
    const attachment = envelope.attachment as AttachmentDescriptor | undefined;
    const validSize = Number.isSafeInteger(attachment?.size) && (attachment?.size ?? -1) >= 0 && (attachment?.size ?? Infinity) <= 8 * 1024 * 1024;
    const supportedImageMime = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(attachment?.mime ?? '');
    const supportedAttachment =
      (attachment?.kind === 'image' && (attachment.version === undefined || attachment.version === 2) && supportedImageMime && validSize) ||
      (attachment?.kind === 'file' && attachment.version === 2 && ['application/pdf', 'text/plain'].includes(attachment.mime) && validSize)
        ? attachment
        : undefined;
    if (supportedAttachment || envelope.reply_to) {
      return {
        kind: 'message',
        body: envelope.caption ?? '',
        attachment: supportedAttachment,
        replyTo: envelope.reply_to,
      };
    }
  } catch {
    // Not an envelope; fall through and treat it as ordinary text.
  }

  return { kind: 'message', body: plaintext };
};

export const createOptimisticDisplayMessage = (
  body: string,
  message: ChatMessageEvent,
  attachment?: AttachmentDescriptor,
  replyTo?: ReplyRef,
): DisplayMessage => ({
  id: message.message_id ?? message.client_message_id,
  clientMessageId: message.client_message_id,
  serverMessageId: message.message_id,
  senderId: message.sender_id,
  body,
  attachment,
  replyTo,
  sentAt: message.sent_at ?? new Date().toISOString(),
  state: message.message_id ? 'sent' : 'sending',
});

/**
 * Sort key for a message.
 *
 * Timestamps arrive in two shapes -- naive UTC from the server ("...T10:00:00") and
 * `toISOString()` locally ("...T10:00:00.000Z") -- and comparing those as strings gives
 * the wrong order. Parsing to an instant is the only thing that works across both.
 * A value we cannot parse sorts last rather than throwing.
 */
export const compareSentAt = (left: string, right: string): number => {
  const leftTime = Date.parse(left.endsWith('Z') ? left : left + 'Z');
  const rightTime = Date.parse(right.endsWith('Z') ? right : right + 'Z');

  if (Number.isNaN(leftTime) && Number.isNaN(rightTime)) return 0;
  if (Number.isNaN(leftTime)) return 1;
  if (Number.isNaN(rightTime)) return -1;
  return leftTime - rightTime;
};

/**
 * Split one decrypted envelope into a message or a reaction.
 *
 * Decryption happens in the session layer, so this stays pure: it never sees key
 * material, and a payload that failed to authenticate never reaches it at all.
 */
export const resolveEnvelope = (
  message: ChatMessageEvent | ChatMessageRecord,
  plaintext: string,
):
  | { kind: 'message'; message: DisplayMessage }
  | { kind: 'reaction'; reaction: ReactionEvent } => {
  const payload = decodeMessagePayload(plaintext);
  const clientMessageId = message.client_message_id;
  const serverMessageId = message.message_id;
  const sentAt = message.sent_at ?? new Date().toISOString();

  if (payload.kind === 'reaction') {
    return {
      kind: 'reaction',
      reaction: {
        id: serverMessageId ?? clientMessageId,
        targetMessageId: payload.targetMessageId,
        senderId: message.sender_id,
        emoji: payload.emoji,
        action: payload.action,
        sentAt,
      },
    };
  }

  return {
    kind: 'message',
    message: {
      id: serverMessageId ?? clientMessageId,
      clientMessageId,
      serverMessageId,
      senderId: message.sender_id,
      body: payload.body,
      attachment: payload.attachment,
      replyTo: payload.replyTo,
      sentAt,
      state: serverMessageId ? 'sent' : 'sending',
    },
  };
};

/**
 * Reconcile the server's echo of a message we sent.
 *
 * A sender cannot decrypt their own ciphertext: the ratchet encrypts to the recipient's
 * chain, not their own. So the echo is never decrypted -- it only confirms the message
 * landed and carries the server's authoritative id and timestamp. Without this the echo
 * would arrive as an undecryptable payload and replace the optimistic bubble with a
 * failure.
 */
export const acknowledgeMessage = (
  previousMessages: DisplayMessage[],
  clientMessageId: string,
  serverMessageId: string | undefined,
  sentAt: string,
): DisplayMessage[] => {
  const index = previousMessages.findIndex(
    (message) => message.clientMessageId === clientMessageId,
  );

  // An echo with no local copy comes from another tab or device. There is nothing to
  // reconcile and nothing we can decrypt, so leave the timeline alone.
  if (index === -1) {
    return previousMessages;
  }

  return previousMessages
    .map((message, position) =>
      position === index
        ? {
            ...message,
            id: serverMessageId ?? message.id,
            serverMessageId,
            sentAt,
            state: 'sent' as const,
          }
        : message,
    )
    .sort((left, right) => compareSentAt(left.sentAt, right.sentAt));
};

export const mergeReactions = (
  previousReactions: ReactionEvent[],
  incomingReaction: ReactionEvent,
) => {
  if (previousReactions.some((reaction) => reaction.id === incomingReaction.id)) {
    return previousReactions;
  }
  return [...previousReactions, incomingReaction];
};

/**
 * Fold the reaction log into a per-message tally.
 *
 * Replaying in send order makes the result independent of arrival order, so a
 * reaction that decrypts before its target message still lands correctly.
 */
export const buildReactionTallies = (
  reactions: ReactionEvent[],
): Map<string, ReactionTally[]> => {
  const byMessage = new Map<string, Map<string, Set<string>>>();

  [...reactions]
    .sort((left, right) => compareSentAt(left.sentAt, right.sentAt))
    .forEach((reaction) => {
      let emojis = byMessage.get(reaction.targetMessageId);
      if (!emojis) {
        emojis = new Map();
        byMessage.set(reaction.targetMessageId, emojis);
      }

      let userIds = emojis.get(reaction.emoji);
      if (!userIds) {
        userIds = new Set();
        emojis.set(reaction.emoji, userIds);
      }

      if (reaction.action === 'add') {
        userIds.add(reaction.senderId);
      } else {
        userIds.delete(reaction.senderId);
      }
    });

  const tallies = new Map<string, ReactionTally[]>();
  byMessage.forEach((emojis, messageId) => {
    const entries = [...emojis.entries()]
      .filter(([, userIds]) => userIds.size > 0)
      .map(([emoji, userIds]) => ({ emoji, userIds: [...userIds] }));

    if (entries.length) {
      tallies.set(messageId, entries);
    }
  });

  return tallies;
};

export const mergeMessages = (
  previousMessages: DisplayMessage[],
  incomingMessage: DisplayMessage,
) => {
  // Match on the server id only when both sides actually have one. Comparing two
  // `undefined` server ids made any second still-pending send collapse onto the first,
  // so firing two messages before the first was acknowledged made one disappear.
  const existingIndex = previousMessages.findIndex((message) => {
    if (message.serverMessageId && incomingMessage.serverMessageId) {
      return message.serverMessageId === incomingMessage.serverMessageId;
    }
    return (
      Boolean(message.clientMessageId) &&
      message.clientMessageId === incomingMessage.clientMessageId
    );
  });

  if (existingIndex === -1) {
    return [...previousMessages, incomingMessage].sort((left, right) =>
      compareSentAt(left.sentAt, right.sentAt),
    );
  }

  // A message we could already read must never be replaced by a failed read of itself.
  // Deliveries are not exactly-once: a reconnect or a history load can present the same
  // event again, and a second decrypt of a consumed message necessarily fails. Letting
  // that failure overwrite the readable copy would turn a delivered message into an
  // error bubble. A failed message may still be replaced, which is how a retry succeeds.
  const existing = previousMessages[existingIndex];
  if (incomingMessage.state === 'failed' && existing.state !== 'failed') {
    return previousMessages;
  }

  return previousMessages.map((message, index) =>
    index === existingIndex ? incomingMessage : message,
  );
};

/**
 * Pick the ciphertext in an envelope map that is meant for this device, or null.
 *
 * The rules are strict on purpose, because the map comes from the relay:
 *
 * - a direct message is only ever read from the entry addressed to *this* device. The
 *   shared `*` entry is a group convention and is ignored here, so a relay cannot hand
 *   a direct chat an envelope that was not made for this device;
 * - a group message is only ever read from the shared `*` entry, never from a
 *   per-device one;
 * - an empty entry is no entry.
 *
 * Null means the message is not addressed to this device (for example it predates the
 * device). The caller reports that; it does not attempt a decrypt of nothing.
 */
export const selectEnvelope = (
  envelopes: Record<string, string>,
  deviceRowId: string | null | undefined,
  kind: 'room' | 'direct' | null,
): string | null => {
  let candidate: string | undefined;
  if (kind === 'room') {
    candidate = Object.hasOwn(envelopes, '*') ? envelopes['*'] : undefined;
  } else if (kind === 'direct' && deviceRowId && deviceRowId !== '*') {
    candidate = Object.hasOwn(envelopes, deviceRowId) ? envelopes[deviceRowId] : undefined;
  }
  return candidate ? candidate : null;
};
