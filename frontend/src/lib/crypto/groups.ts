/**
 * Group messaging on top of Sender Keys.
 *
 * Distribution is the interesting part: a sender key is itself secret, so it is sent to
 * each member through the *pairwise* Double Ratchet session with that member. Groups
 * therefore depend on 1:1 sessions working, and inherit their authentication -- a
 * distribution message can only have come from someone who holds that pairwise session.
 */
import { KEY_LEN, fromBase64, fromUtf8, toBase64, utf8 } from './primitives';
import {
  acceptDistribution,
  buildDistribution,
  createSenderKey,
  groupAssociatedData,
  senderKeyDecrypt,
  senderKeyEncrypt,
} from './senderKey';
import type { SenderKeyDistribution, SenderKeyState } from './senderKey';
import type { CryptoStore } from './store';
import type { SessionManager } from './session';
import { DecryptionFailure } from './session';

/** Marks a pairwise plaintext as a sender key distribution rather than a chat message. */
const DISTRIBUTION_MARKER = '_wc_sender_key';

/** Largest value the uint32 iteration field of the wire format can carry. */
const MAX_ITERATION = 0xffffffff;

/**
 * Where a group's chains for one membership epoch live.
 *
 * Epoch 0 is the original, pre-epoch format and keeps the bare group id, so groups that
 * existed before epochs still decrypt exactly as they did. Later epochs get their own
 * scope, and because the scope is also the distribution id it is part of every
 * ciphertext's associated data: a message cannot be relabelled as belonging to a
 * different epoch, and a chain from one epoch cannot be used in another.
 */
export const senderKeyScope = (groupId: string, epoch: number): string => {
  if (!Number.isInteger(epoch) || epoch < 0) {
    throw new RangeError('Group epoch must be a non-negative integer.');
  }
  return epoch === 0 ? groupId : `${groupId}@${epoch}`;
};

/**
 * We hold no sender key for this member in this epoch.
 *
 * Distinct from a failed authentication so callers can say what is actually wrong
 * (waiting for a key) instead of implying the message was tampered with.
 */
export class MissingSenderKey extends DecryptionFailure {
  readonly groupId: string;
  readonly senderId: string;
  readonly epoch: number;

  constructor(groupId: string, senderId: string, epoch: number) {
    super('No sender key for this member in this group epoch yet.');
    this.name = 'MissingSenderKey';
    this.groupId = groupId;
    this.senderId = senderId;
    this.epoch = epoch;
  }
}

/**
 * A sender key distribution was well formed but must not be trusted: wrong group, a
 * sender that is not who the pairwise session says it is, or a non-member.
 */
export class InvalidDistribution extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDistribution';
  }
}

/**
 * What the caller knows about a distribution from *outside* its plaintext.
 *
 * Everything inside the plaintext is chosen by whoever encrypted it, so none of it can
 * be used to decide who the sender is. These values come from the authenticated
 * channel instead.
 */
export type DistributionContext = {
  /** The group the distribution arrived for (the chat id on the relay event). */
  groupId: string;
  /** The membership epoch the relay event named; the server only relays the current one. */
  epoch: number;
  /** Who the pairwise session says sent it: the user whose ratchet decrypted it. */
  authenticatedSenderId: string;
  /** The group's current membership, from the server. */
  memberIds: readonly string[];
};

export type EncodedDistribution = {
  [DISTRIBUTION_MARKER]: 1;
  distributionId: string;
  senderId: string;
  iteration: number;
  chainKey: string;
  signingPublicKey: string;
};

export const encodeDistribution = (distribution: SenderKeyDistribution): string =>
  JSON.stringify({
    [DISTRIBUTION_MARKER]: 1,
    distributionId: distribution.distributionId,
    senderId: distribution.senderId,
    iteration: distribution.iteration,
    chainKey: toBase64(distribution.chainKey),
    signingPublicKey: toBase64(distribution.signingPublicKey),
  } satisfies EncodedDistribution);

/** Returns null when the plaintext is an ordinary message rather than a distribution. */
export const decodeDistribution = (plaintext: string): SenderKeyDistribution | null => {
  if (!plaintext.startsWith('{')) {
    return null;
  }

  try {
    const parsed = JSON.parse(plaintext) as Partial<EncodedDistribution>;
    if (parsed[DISTRIBUTION_MARKER] !== 1) {
      return null;
    }
    if (
      typeof parsed.distributionId !== 'string' ||
      typeof parsed.senderId !== 'string' ||
      typeof parsed.chainKey !== 'string' ||
      typeof parsed.signingPublicKey !== 'string' ||
      !parsed.distributionId ||
      !parsed.senderId
    ) {
      return null;
    }

    // The iteration is attacker-controlled once a member is hostile. Anything that is not
    // a uint32 would wrap in the wire format and desynchronise the chain.
    const iteration = parsed.iteration ?? 0;
    if (!Number.isInteger(iteration) || iteration < 0 || iteration > MAX_ITERATION) {
      return null;
    }

    const chainKey = fromBase64(parsed.chainKey);
    const signingPublicKey = fromBase64(parsed.signingPublicKey);
    if (chainKey.length !== KEY_LEN || signingPublicKey.length !== KEY_LEN) {
      return null;
    }

    return {
      distributionId: parsed.distributionId,
      senderId: parsed.senderId,
      iteration,
      chainKey,
      signingPublicKey,
    };
  } catch {
    return null;
  }
};

/**
 * One sender key distribution, already encrypted for one specific *device*.
 *
 * A member with two installations needs two of these: each holds its own pairwise
 * ratchet, so there is no single ciphertext both can read.
 */
export type PendingDistribution = {
  userId: string;
  deviceRowId: string;
  ciphertext: string;
};

export class GroupSessionManager {
  private readonly store: CryptoStore;
  private readonly sessions: SessionManager;
  private readonly selfId: string;

  /** Serialises per group, so two sends cannot both advance the same chain. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: { store: CryptoStore; sessions: SessionManager; selfId: string }) {
    this.store = options.store;
    this.sessions = options.sessions;
    this.selfId = options.selfId;
  }

  private enqueue<T>(groupId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(groupId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.queues.set(
      groupId,
      next.catch(() => undefined),
    );
    return next;
  }

  /**
   * Encrypt a group message under the given epoch's chain, along with any sender key
   * distributions that still need sending.
   *
   * The first send in an epoch creates a fresh chain, with new random key material and a
   * new signing key, and distributes it to `memberIds`. That is what makes removal
   * effective: nothing a departed member holds is an input to the new chain.
   *
   * `memberIds` must be the *current* roster. Distributions are encrypted here but sent
   * by the caller, because delivery is the app's job.
   */
  encrypt(
    groupId: string,
    epoch: number,
    memberIds: string[],
    plaintext: string,
  ): Promise<{ message: string; distributions: PendingDistribution[] }> {
    const scope = senderKeyScope(groupId, epoch);
    return this.enqueue(groupId, () => this.store.withExclusiveLock(`group:${groupId}`, async () => {
      let state = await this.store.loadSenderKey(scope, this.selfId);
      let distributions: PendingDistribution[] = [];

      if (!state) {
        state = createSenderKey(scope, this.selfId);
        distributions = await this.buildDistributions(state, memberIds);
      }

      const result = await senderKeyEncrypt(
        state,
        utf8(plaintext),
        groupAssociatedData(scope, this.selfId),
      );
      await this.store.saveSenderKey(result.state);

      return { message: toBase64(result.message), distributions };
    }));
  }

  /**
   * Decrypt a group message from `senderId` that was sent under `epoch`.
   *
   * Fails closed: with no chain for that sender and epoch this throws
   * {@link MissingSenderKey} rather than trying some other epoch's key.
   */
  decrypt(
    groupId: string,
    epoch: number,
    senderId: string,
    ciphertextBase64: string,
  ): Promise<string> {
    const scope = senderKeyScope(groupId, epoch);
    return this.enqueue(groupId, () => this.store.withExclusiveLock(`group:${groupId}`, async () => {
      const state = await this.store.loadSenderKey(scope, senderId);
      if (!state) {
        throw new MissingSenderKey(groupId, senderId, epoch);
      }

      let message: Uint8Array;
      try {
        message = fromBase64(ciphertextBase64);
      } catch (error) {
        throw new DecryptionFailure('Group message is not valid base64.', { cause: error });
      }

      let result;
      try {
        result = await senderKeyDecrypt(state, message, groupAssociatedData(scope, senderId));
      } catch (error) {
        throw new DecryptionFailure('Group message failed authentication.', { cause: error });
      }

      await this.store.saveSenderKey(result.state);
      return fromUtf8(result.plaintext);
    }));
  }

  /**
   * Store a sender key received from another member.
   *
   * Fails closed. The distribution's own fields are attacker-chosen, so before anything
   * is stored it must agree with what the authenticated pairwise session proved:
   *
   * - it is for the group it arrived for, not another one;
   * - its claimed owner is the user whose session decrypted it. Without this a member
   *   could install a chain for *someone else* under their own signing key and then
   *   forge that person's messages;
   * - that user is currently a member of the group.
   */
  async acceptDistribution(
    distribution: SenderKeyDistribution,
    context: DistributionContext,
  ): Promise<void> {
    // The distribution id is the epoch scope, so this one comparison checks both the group
    // and the epoch the relay event claimed.
    const scope = senderKeyScope(context.groupId, context.epoch);
    if (distribution.distributionId !== scope) {
      throw new InvalidDistribution(
        'Sender key distribution is for a different group or membership epoch.',
      );
    }
    if (distribution.senderId !== context.authenticatedSenderId) {
      throw new InvalidDistribution(
        'Sender key distribution names a different owner than the session that carried it.',
      );
    }
    if (!context.memberIds.includes(context.authenticatedSenderId)) {
      throw new InvalidDistribution('Sender key distribution is from a non-member.');
    }
    if (distribution.senderId === this.selfId) {
      // Our own key, echoed back from another device. Ours is authoritative.
      return;
    }

    await this.store.withExclusiveLock(`group:${context.groupId}`, async () => {
      const existing = await this.store.loadSenderKey(scope, distribution.senderId);
      if (
        existing &&
        existing.iteration >= distribution.iteration &&
        existing.signingPublicKey.length === distribution.signingPublicKey.length &&
        existing.signingPublicKey.every((byte, index) => byte === distribution.signingPublicKey[index])
      ) {
        // The same chain, delivered again (a resync, or a retry). Keeping what we have
        // preserves its skipped message keys and never winds the chain backwards.
        return;
      }
      await this.store.saveSenderKey(acceptDistribution(distribution));
    });
  }

  /**
   * Begin our chain for a new membership epoch and return the distributions to send.
   *
   * Call this when the group moves to `epoch`. It is idempotent: if our chain for that
   * epoch already exists it returns nothing, because it was already distributed.
   * Previous epochs' chains are left alone so late messages from them can still be read.
   */
  startEpoch(
    groupId: string,
    epoch: number,
    memberIds: string[],
  ): Promise<PendingDistribution[]> {
    const scope = senderKeyScope(groupId, epoch);
    return this.enqueue(groupId, () => this.store.withExclusiveLock(`group:${groupId}`, async () => {
      if (await this.store.loadSenderKey(scope, this.selfId)) {
        return [];
      }
      const state = createSenderKey(scope, this.selfId);
      const distributions = await this.buildDistributions(state, memberIds);
      await this.store.saveSenderKey(state);
      return distributions;
    }));
  }

  /**
   * Re-send our chain for `epoch` to one member who asked for it.
   *
   * Used to answer a key request. It sends the chain as it is *now*, so the requester
   * can read what we send from here on, not what we sent before; history they missed
   * stays unreadable to them. Returns nothing if we have no chain of our own for that
   * epoch (we never redistribute a chain someone else owns), in which case the caller
   * should start the epoch instead.
   */
  distributeTo(groupId: string, epoch: number, userId: string): Promise<PendingDistribution[]> {
    const scope = senderKeyScope(groupId, epoch);
    return this.enqueue(groupId, () => this.store.withExclusiveLock(`group:${groupId}`, async () => {
      if (userId === this.selfId) {
        return [];
      }
      const state = await this.store.loadSenderKey(scope, this.selfId);
      // Only a chain we own has a signing private key. Anything else is a chain we were
      // *given*, and handing it on would let us vouch for someone else's key.
      if (!state?.signingPrivateKey) {
        return [];
      }
      return this.buildDistributions(state, [userId]);
    }));
  }

  /** Forget every chain for a group, in every epoch, for example when we leave it. */
  async forget(groupId: string): Promise<void> {
    await this.store.withExclusiveLock(`group:${groupId}`, () =>
      this.store.clearSenderKeys(groupId),
    );
  }

  private async buildDistributions(
    state: SenderKeyState,
    memberIds: string[],
  ): Promise<PendingDistribution[]> {
    const payload = encodeDistribution(buildDistribution(state));
    const recipients = memberIds.filter((memberId) => memberId !== this.selfId);

    const perMember = await Promise.all(
      recipients.map(async (userId) => {
        try {
          // One ciphertext per device the member has.
          const envelopes = await this.sessions.encryptForUser(userId, payload);
          return Object.entries(envelopes).map(([deviceRowId, ciphertext]) => ({
            userId,
            deviceRowId,
            ciphertext,
          }));
        } catch {
          // One unreachable member must not block the group. They will get the key on
          // the next rotation, and until then simply cannot read our messages.
          return [];
        }
      }),
    );

    return perMember.flat();
  }
}
