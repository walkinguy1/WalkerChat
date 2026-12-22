import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import {
  fetchBootstrap,
  fetchContacts,
  blockContact,
  addGroupMember,
  fetchHistory,
  fetchIceConfig,
  claimPrekeyBundle,
  createChat,
  fetchDevices,
  fetchPrekeyCount,
  fetchWsTicket,
  ApiError,
  exchangeSupabaseSession,
  onboardSupabaseAccount,
  linkExistingAccount,
  login,
  logout,
  publishKeys,
  searchUsers,
  sendContactRequest,
  respondContactRequest,
  unblockContact,
  removeGroupMember,
  removeContact,
  renameGroup,
  uploadOneTimePreKeys,
  type WalkerChatTokenResponse,
} from './lib/api';
import {
  getSupabaseSession,
  refreshSupabaseSession,
  signOutSupabase,
  startGoogleSignIn,
  subscribeToSupabaseSession,
} from './lib/auth';
import {
  CryptoStore,
  accountVaultDatabaseName,
  legacyVaultDatabaseName as legacyVaultDatabaseNameFor,
} from './lib/crypto/store';
import { toBase64, wipe } from './lib/crypto/primitives';
import {
  DecryptionFailure,
  SessionManager,
  bootstrapIdentity,
  replenishOneTimePreKeys,
} from './lib/crypto/session';
import { GroupSessionManager, MissingSenderKey, decodeDistribution } from './lib/crypto/groups';
import { RekeyTracker, ResponseThrottle } from './lib/crypto/rekey';
import {
  buildReactionTallies,
  belongsToActiveChat,
  buildReplyRef,
  acknowledgeMessage,
  createOptimisticDisplayMessage,
  encodeMessagePayload,
  encodeReactionPayload,
  groupEpochOf,
  selectEnvelope,
  mergeMessages,
  mergeReactions,
  resolveEnvelope,
} from './lib/chat';
import { encryptAndUploadAttachment } from './lib/media';
import { clearSearchIndex, indexChatMessages } from './lib/search';
import { pushToast, clearToasts } from './lib/toast';
import { useWebSocket } from './hooks/useWebSocket';
import { useWebRTC, type OutboundSignal } from './hooks/useWebRTC';
import { SignIn } from './components/SignIn';
import { AuthOnboarding } from './components/AuthOnboarding';
import { VaultUnlock } from './components/VaultUnlock';
import { EmptyWorkspace } from './components/EmptyWorkspace';
import { Sidebar, type ConversationSummary } from './components/Sidebar';
import { ChatHeader } from './components/ChatHeader';
import { MessageList, type HistoryState } from './components/MessageList';
import { Composer } from './components/Composer';
import { CallOverlay } from './components/CallOverlay';
import { CommandPalette } from './components/CommandPalette';
import { Lightbox, type LightboxImage } from './components/Lightbox';
import { SafetyNumberDialog } from './components/SafetyNumberDialog';
import { NewChatDialog } from './components/NewChatDialog';
import { GroupSettingsDialog } from './components/GroupSettingsDialog';
import { useSafetyNumber } from './hooks/useSafetyNumber';
import { Toaster } from './components/ui/Toaster';
import { Logo } from './components/ui/Logo';
import type {
  BootstrapResponse,
  CallMediaKind,
  ChatMessageEvent,
  ChatMessageRecord,
  DisplayMessage,
  AttachmentDescriptor,
  ReactionEvent,
  RealtimeEvent,
  MembershipChangedEvent,
  SenderKeyEvent,
  SenderKeyRequestEvent,
  ReplyRef,
  WebRtcSignalEvent,
} from './types/chat';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302'] }];

const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:8000';
const wsBaseUrl = import.meta.env.VITE_WS_URL ?? 'ws://localhost:8000';

const App = () => {
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const activeChatIdRef = useRef<string | null>(activeChatId);
  activeChatIdRef.current = activeChatId;
  const [draft, setDraft] = useState('');
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  /** Reaction log for the open thread; folded into tallies below. */
  const [reactions, setReactions] = useState<ReactionEvent[]>([]);
  const [replyTo, setReplyTo] = useState<DisplayMessage | null>(null);
  /** Raw ciphertext records; decrypted by a separate effect once a key exists. */
  const [historyRecords, setHistoryRecords] = useState<ChatMessageRecord[]>([]);
  const [historyState, setHistoryState] = useState<HistoryState>('idle');
  /** Which thread the state above belongs to, so a switch can reset it. */
  const [loadedChatId, setLoadedChatId] = useState<string | null>(null);
  const [bootstrapState, setBootstrapState] = useState<
    'signed_out' | 'loading' | 'ready' | 'error'
  >('signed_out');
  const [typingUserId, setTypingUserId] = useState<string | null>(null);
  const [presenceByUserId, setPresenceByUserId] = useState<Record<string, 'online' | 'offline'>>(
    {},
  );
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [wsTicket, setWsTicket] = useState<string | null>(null);
  const [sessionManager, setSessionManager] = useState<SessionManager | null>(null);
  const [groupManager, setGroupManager] = useState<GroupSessionManager | null>(null);
  /** This installation's ids: the local one, and the row the server addresses. */
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [deviceRowId, setDeviceRowId] = useState<string | null>(null);
  const [cryptoStore, setCryptoStore] = useState<CryptoStore | null>(null);
  const [signingInUsername, setSigningInUsername] = useState<string | null>(null);
  const [authFlow, setAuthFlow] = useState<'signed_out' | 'onboarding' | 'vault'>('signed_out');
  const [pendingTokenData, setPendingTokenData] = useState<WalkerChatTokenResponse | null>(null);
  const [pendingSupabaseToken, setPendingSupabaseToken] = useState<string | null>(null);
  const [vaultDatabaseName, setVaultDatabaseName] = useState('');
  const [legacyVaultDatabaseName, setLegacyVaultDatabaseName] = useState<string | null>(null);
  const [vaultIsNew, setVaultIsNew] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const processedSupabaseToken = useRef<string | null>(null);
  const activeApplicationToken = useRef<string | null>(null);
  const activeApplicationUserId = useRef<string | null>(null);
  const activeCryptoStore = useRef<CryptoStore | null>(null);
  const activeSessionManager = useRef<SessionManager | null>(null);
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const [iceServers, setIceServers] = useState<RTCIceServer[]>(DEFAULT_ICE_SERVERS);
  const [iceNotice, setIceNotice] = useState<string | null>(null);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isSafetyNumberOpen, setIsSafetyNumberOpen] = useState(false);
  const [isNewChatOpen, setIsNewChatOpen] = useState(false);
  const [isGroupSettingsOpen, setIsGroupSettingsOpen] = useState(false);
  /** Peers whose identity key changed during this session. */
  const [changedPeerIds, setChangedPeerIds] = useState<Set<string>>(new Set());

  const typingTimeoutRef = useRef<number | null>(null);
  // Set after useWebRTC initialises, so the socket handler below can reach it
  // without the two hooks depending on each other.
  const handleSignalRef = useRef<((signal: WebRtcSignalEvent) => void) | null>(null);
  // Same pattern for message decryption: the socket handler is defined above the
  // session state it needs.
  const decryptEnvelopeRef = useRef<
    ((record: ChatMessageEvent | ChatMessageRecord) => Promise<
      ReturnType<typeof resolveEnvelope> | null
    >) | null
  >(null);
  const acceptSenderKeyRef = useRef<((event: SenderKeyEvent) => Promise<void>) | null>(null);
  const membershipChangedRef = useRef<((event: MembershipChangedEvent) => Promise<void>) | null>(
    null,
  );
  const keyRequestRef = useRef<((event: SenderKeyRequestEvent) => Promise<void>) | null>(null);
  const missingKeyRef = useRef<
    ((error: MissingSenderKey, record: ChatMessageEvent | ChatMessageRecord) => NonNullable<DisplayMessage['failure']>) | null
  >(null);
  const staleEpochRef = useRef<(() => void) | null>(null);
  const bootstrapRef = useRef<BootstrapResponse | null>(null);
  // Policy objects, not state: nothing renders from them.
  const [rekeyTracker] = useState(() => new RekeyTracker());
  const [responseThrottle] = useState(() => new ResponseThrottle());
  /** Messages waiting on a sender key, so they can be retried the moment it arrives. */
  const awaitingKeyRef = useRef(
    new Map<string, { record: ChatMessageEvent | ChatMessageRecord; epoch: number }>(),
  );

  const currentUser = useMemo(
    () => bootstrap?.users.find((user) => user.id === selectedUserId) ?? null,
    [bootstrap, selectedUserId],
  );
  useEffect(() => {
    activeApplicationToken.current = authToken;
    activeApplicationUserId.current = selectedUserId;
    activeCryptoStore.current = cryptoStore;
    activeSessionManager.current = sessionManager;
  }, [authToken, cryptoStore, selectedUserId, sessionManager]);

  useEffect(() => {
    let active = true;
    const acceptSession = async (session: Awaited<ReturnType<typeof getSupabaseSession>>) => {
      if (!active) return;
      if (!session) {
        processedSupabaseToken.current = null;
        const oldToken = activeApplicationToken.current;
        if (oldToken) void logout(apiUrl, oldToken).catch(() => undefined);
        activeSessionManager.current?.close();
        activeCryptoStore.current?.close();
        clearSearchIndex();
        setAuthToken(null);
        setPendingTokenData(null);
        setPendingSupabaseToken(null);
        setAuthFlow('signed_out');
        setBootstrap(null);
        setSelectedUserId(null);
        setActiveChatId(null);
        setBootstrapState('signed_out');
        setCryptoStore(null);
        setSessionManager(null);
        setGroupManager(null);
        setDeviceId(null);
        setDeviceRowId(null);
        setWsTicket(null);
        setMessages([]);
        setHistoryRecords([]);
        setReactions([]);
        setLightboxImage(null);
        setAuthError(null);
        return;
      }
      const accessToken = session.access_token;
      if (processedSupabaseToken.current === accessToken) return;
      processedSupabaseToken.current = accessToken;
      setAuthBusy(true);
      setAuthError(null);
      try {
        const tokenData = await exchangeSupabaseSession(apiUrl, accessToken);
        if (!active) return;
        setPendingSupabaseToken(accessToken);
        if (
          activeApplicationToken.current &&
          activeApplicationUserId.current === tokenData.user_id
        ) {
          try {
            await logout(apiUrl, activeApplicationToken.current);
          } catch {
            // A session refresh may race with the previous token's expiry.
          }
          setAuthToken(tokenData.access_token);
          return;
        }
        activeSessionManager.current?.close();
        activeCryptoStore.current?.close();
        clearSearchIndex();
        setBootstrap(null);
        setActiveChatId(null);
        setMessages([]);
        setHistoryRecords([]);
        setReactions([]);
        setLightboxImage(null);
        setCryptoStore(null);
        setSessionManager(null);
        setGroupManager(null);
        setPendingTokenData(tokenData);
        await prepareVault(tokenData);
        if (!active) return;
        setAuthFlow('vault');
      } catch (error) {
        if (!active) return;
        if (error instanceof ApiError && error.status === 404 && error.code === 'identity_not_onboarded') {
          setPendingSupabaseToken(accessToken);
          setAuthFlow('onboarding');
        } else if (error instanceof ApiError && error.status === 401) {
          try {
            const refreshed = await refreshSupabaseSession();
            if (refreshed && refreshed.access_token !== accessToken) {
              processedSupabaseToken.current = null;
              await acceptSession(refreshed);
              return;
            }
          } catch {
            // The safe sign-in error below avoids exposing provider response details.
          }
          setAuthError('Your Google session expired. Sign in again to continue.');
        } else {
          setAuthError(error instanceof Error ? error.message : 'Unable to restore your sign-in session.');
        }
      } finally {
        if (active) setAuthBusy(false);
      }
    };

    const unsubscribe = subscribeToSupabaseSession((session) => void acceptSession(session));
    void getSupabaseSession()
      .then((session) => acceptSession(session))
      .catch((error: unknown) => {
        if (active) setAuthError(error instanceof Error ? error.message : 'Unable to restore your sign-in session.');
      });

    const url = new URL(window.location.href);
    if (url.searchParams.has('error') || url.hash.includes('error=')) {
      queueMicrotask(() => {
        if (active) setAuthError('Google sign-in was canceled or could not be completed.');
      });
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const activeChat = useMemo(
    () => bootstrap?.chats.find((chat) => chat.id === activeChatId) ?? null,
    [activeChatId, bootstrap],
  );

  // Primitives for callbacks that must not be recreated when the bootstrap is refreshed.
  // A refresh makes new `activeChat` and `currentUser` objects; a callback that depended on
  // them would change identity, and the history effect would then decrypt every stored
  // message a second time, which fails for anything already consumed.
  const currentUserId = currentUser?.id ?? null;
  const activeChatKind = activeChat?.kind ?? null;

  const peer = useMemo(() => {
    if (!activeChat || !currentUser) return null;
    return activeChat.members.find((member) => member.user_id !== currentUser.id) ?? null;
  }, [activeChat, currentUser]);

  const safetyNumber = useSafetyNumber({
    store: cryptoStore,
    selfUserId: currentUser?.id ?? null,
    selfIdentityKey: sessionManager?.identityKey ?? null,
    peerUserId: peer?.user_id ?? null,
    changedPeerIds,
  });

  /** Replaying the reaction log in send order makes arrival order irrelevant. */
  const reactionsByMessageId = useMemo(() => buildReactionTallies(reactions), [reactions]);

  const socketUrl = wsTicket
    ? `${wsBaseUrl}/api/ws/chat?ticket=${encodeURIComponent(wsTicket)}`
    : null;

  const { connectionState, sendMessage } = useWebSocket<RealtimeEvent>(socketUrl, {
    onMessage: (message) => {
      // Call signals are handled before the chat guards so an incoming call
      // still rings while chat state is settling.
      if (message.type.startsWith('webrtc_')) {
        handleSignalRef.current?.(message as WebRtcSignalEvent);
        return;
      }

      if (message.type === 'membership_changed') {
        void membershipChangedRef.current?.(message);
        return;
      }

      if (message.type === 'sender_key_request') {
        void keyRequestRef.current?.(message);
        return;
      }

      if (message.type === 'sender_key') {
        // Group key setup. It is for whichever group it names, not necessarily the one on
        // screen, so it is handled before the active-chat guard below.
        void acceptSenderKeyRef.current?.(message);
        return;
      }

      if (!activeChat || !currentUser) {
        return;
      }

      if (message.type === 'chat_message') {
        if (message.chat_id === activeChat.id) {
          // Our own echo: the ratchet encrypts to the recipient's chain, so we cannot
          // decrypt it. It only confirms delivery and carries the server's id.
          if (message.sender_id === currentUser.id) {
            setMessages((previousMessages) =>
              acknowledgeMessage(
                previousMessages,
                message.client_message_id,
                message.message_id,
                message.sent_at ?? new Date().toISOString(),
              ),
            );
            return;
          }

          void decryptEnvelopeRef.current?.(message).then((resolved) => {
            if (!resolved || !belongsToActiveChat(message.chat_id, activeChatIdRef.current)) {
              return;
            }
            if (resolved.kind === 'reaction') {
              setReactions((previousReactions) =>
                mergeReactions(previousReactions, resolved.reaction),
              );
              return;
            }
            setMessages((previousMessages) =>
              mergeMessages(previousMessages, resolved.message),
            );
          });
        }
        return;
      }

      if (message.type === 'typing') {
        if (message.chat_id === activeChat.id && message.target_id === currentUser.id) {
          setTypingUserId(message.is_typing ? message.sender_id : null);
        }
        return;
      }

      if (message.type === 'presence') {
        if (message.chat_id === activeChat.id && message.target_id === currentUser.id) {
          setPresenceByUserId((previousState) => ({
            ...previousState,
            [message.user_id]: message.state,
          }));
        }
        return;
      }

      if (message.type === 'error') {
        if (message.code === 'stale_group_epoch') {
          // Not a dead end: refresh the group and rotate, then the message can be resent.
          staleEpochRef.current?.();
          pushToast('This group just changed. Your message was not sent; try again in a moment.');
          return;
        }
        pushToast(message.detail);
      }
    },
    onClose: (event) => {
      if (event.code === 4001) {
        setWsTicket(null);
        pushToast('Your secure session expired. Sign in again to continue.');
      }
    },
  });

  const isSocketOpen = connectionState === 'open';

  const sendCallSignal = useCallback(
    (signal: OutboundSignal) => {
      if (!currentUser) {
        return false;
      }

      return sendMessage({ ...signal, sender_id: currentUser.id } satisfies WebRtcSignalEvent);
    },
    // sendMessage is re-created each render but only reads a socket ref, so it
    // is safe to leave out of the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentUser],
  );

  const call = useWebRTC({
    sendSignal: sendCallSignal,
    iceServers,
    socketOpen: isSocketOpen,
    onError: (message) => pushToast(message),
  });

  // Named from the call's own chat, which need not be the one that is open.
  const callPeer = bootstrap?.chats
    .find((chat) => chat.id === call.callRoute?.chatId)
    ?.members.find((member) => member.user_id === call.callRoute?.peerId);

  useEffect(() => {
    handleSignalRef.current = (signal) => {
      void call.handleSignal(signal);
    };
  }, [call]);

  useEffect(() => {
    if (!authToken) {
      return;
    }

    let isActive = true;

    fetchIceConfig(apiUrl, authToken)
      .then((servers) => {
        if (isActive && servers.length) {
          setIceServers(servers);
          setIceNotice(servers.some((server) => [server.urls].flat().some((url) => /^turns?:/i.test(url)))
            ? null : 'No TURN relay is configured. Calls may not connect on some networks.');
        }
      })
      .catch(() => {
        if (isActive) {
          setIceServers(DEFAULT_ICE_SERVERS);
          setIceNotice('Call configuration unavailable. Some networks may not connect.');
        }
      });

    return () => {
      isActive = false;
    };
  }, [authToken]);

  useEffect(() => {
    if (!authToken) {
      return;
    }

    let isActive = true;

    const loadSessionState = async () => {
      setBootstrapState('loading');

      try {
        const [bootstrapPayload, ticketPayload] = await Promise.all([
          fetchBootstrap(apiUrl, authToken),
          fetchWsTicket(apiUrl, authToken),
        ]);
        if (!isActive) {
          return;
        }

        setBootstrap(bootstrapPayload);
        setSelectedUserId((currentValue) => currentValue ?? bootstrapPayload.users[0]?.id ?? null);
        setActiveChatId((currentValue) => currentValue ?? bootstrapPayload.chats[0]?.id ?? null);
        setPresenceByUserId(
          Object.fromEntries(bootstrapPayload.users.map((user) => [user.id, user.presence_state])),
        );
        setWsTicket(ticketPayload.ticket);
        setBootstrapState('ready');
      } catch (error) {
        console.error('Unable to load authenticated bootstrap data.', error);
        if (isActive) {
          setBootstrapState('error');
          pushToast(error instanceof Error ? error.message : 'Unable to load session.');
        }
      }
    };

    void loadSessionState();

    return () => {
      isActive = false;
    };
  }, [authToken]);

  // Reset thread-scoped state during render rather than in an effect, so the
  // outgoing thread's messages never paint into the incoming one for a frame.
  if (activeChatId !== loadedChatId) {
    setLoadedChatId(activeChatId);
    setMessages([]);
    setReactions([]);
    setReplyTo(null);
    setDraft('');
    setIsGroupSettingsOpen(false);
    setHistoryRecords([]);
    setTypingUserId(null);
    setHistoryState(activeChatId ? 'loading' : 'idle');
  }

  /**
   * Fetch ciphertext for the open thread.
   *
   * Deliberately does not depend on the session key: decryption is a separate
   * effect below. Keeping them apart stops the key arriving from re-triggering
   * a network round trip for history we already hold.
   */
  useEffect(() => {
    // History is resolved per device, so wait until we know which one we are.
    if (!activeChatId || !authToken || !deviceId) {
      return;
    }

    let isActive = true;

    fetchHistory(apiUrl, activeChatId, authToken, deviceId)
      .then((payload) => {
        if (!isActive) return;
        setHistoryRecords(payload.items);
        setHistoryState('ready');
      })
      .catch((error) => {
        console.error('Unable to load encrypted history.', error);
        if (!isActive) return;
        setHistoryState('error');
        pushToast(error instanceof Error ? error.message : 'Unable to load history.');
      });

    return () => {
      isActive = false;
    };
  }, [activeChatId, authToken, deviceId]);

  /**
   * Decrypt one stored or live envelope.
   *
   * A message that does not authenticate becomes a visibly failed bubble. It is never
   * rendered as text: the previous implementation fell back to reading the payload as
   * plaintext, which let anyone able to write a message row inject messages that looked
   * end-to-end encrypted.
   */
  const decryptEnvelope = useCallback(
    async (
      record: ChatMessageEvent | ChatMessageRecord,
    ): Promise<ReturnType<typeof resolveEnvelope> | null> => {
      if (!sessionManager) {
        return null;
      }

      // A live event carries the whole envelope map and we pick ours out; a history
      // record has already been resolved to this device's single envelope.
      const ciphertext =
        'ciphertext' in record
          ? record.ciphertext
          : (selectEnvelope(record.envelopes, deviceRowId, activeChatKind) ?? undefined);

      // Our own messages are unreadable from the ciphertext by design, so they come
      // from the local sent log instead.
      if (currentUserId && record.sender_id === currentUserId) {
        const clientMessageId = record.client_message_id;
        const ownPlaintext = clientMessageId
          ? await cryptoStore?.loadOutgoingMessage(clientMessageId)
          : null;

        if (ownPlaintext == null) {
          // Sent from another device, or from a browser profile whose log we do not
          // have. Saying so is better than showing a decryption failure.
          return {
            kind: 'message',
            message: {
              id: record.message_id ?? clientMessageId,
              clientMessageId,
              serverMessageId: record.message_id,
              senderId: record.sender_id,
              body: '',
              sentAt: record.sent_at ?? new Date().toISOString(),
              state: 'failed',
              failure: 'undecryptable',
            },
          };
        }

        return resolveEnvelope(record, ownPlaintext);
      }

      try {
        // Group messages ride a sender key chain; direct messages ride the pairwise
        // ratchet. Which one applies is a property of the chat, not the payload.
        // Group messages ride a sender key chain, keyed by sender account. Direct
        // messages ride the pairwise ratchet, keyed by sender *device*.
        let plaintext: string;
        if (activeChatKind === 'room' && activeChatId && groupManager) {
          plaintext = await groupManager.decrypt(
            activeChatId,
            // A null epoch is a message stored before epochs existed: the original format.
            record.group_epoch ?? 0,
            record.sender_id,
            ciphertext ?? '',
          );
        } else {
          if (!record.sender_device_row_id) {
            throw new DecryptionFailure('Message does not name a sender device.');
          }
          plaintext = await sessionManager.decrypt(
            { userId: record.sender_id, deviceRowId: record.sender_device_row_id },
            ciphertext ?? '',
          );
        }
        return resolveEnvelope(record, plaintext);
      } catch (error) {
        if (!(error instanceof DecryptionFailure)) {
          throw error;
        }

        // Say why. A missing group key is recoverable and is being asked for; anything
        // else is a ciphertext that did not authenticate. Neither is shown as text.
        const failure: NonNullable<DisplayMessage['failure']> =
          error instanceof MissingSenderKey
            ? (missingKeyRef.current?.(error, record) ?? 'awaiting_key')
            : 'undecryptable';

        const clientMessageId = record.client_message_id;
        return {
          kind: 'message',
          message: {
            id: record.message_id ?? clientMessageId,
            clientMessageId,
            serverMessageId: record.message_id,
            senderId: record.sender_id,
            body: '',
            sentAt: record.sent_at ?? new Date().toISOString(),
            state: 'failed',
            failure,
          },
        };
      }
    },
    [activeChatId, activeChatKind, cryptoStore, currentUserId, deviceRowId, groupManager, sessionManager],
  );

  /**
   * Unwrap a sender key distribution and store the sender's chain for that group.
   *
   * A distribution that does not decrypt is dropped in silence: it means we have no
   * pairwise session with the claimed sender, which is exactly what a forged one would
   * look like.
   */
  const acceptSenderKey = useCallback(
    async (event: SenderKeyEvent) => {
      if (!sessionManager || !groupManager) {
        return;
      }

      if (!event.sender_device_row_id) {
        return;
      }

      try {
        const plaintext = await sessionManager.decrypt(
          { userId: event.sender_id, deviceRowId: event.sender_device_row_id },
          event.ciphertext,
        );
        const distribution = decodeDistribution(plaintext);
        if (!distribution) {
          return;
        }

        const rosterOf = (payload: BootstrapResponse | null) =>
          payload?.chats
            .find((chat) => chat.id === event.chat_id)
            ?.members.map((member) => member.user_id) ?? [];

        let memberIds = rosterOf(bootstrap);
        if (!memberIds.includes(event.sender_id) && authToken) {
          // Our roster is only fetched once per session, so a member added since then is
          // unknown to it. The server is authoritative: refresh before refusing.
          const fresh = await fetchBootstrap(apiUrl, authToken);
          setBootstrap(fresh);
          memberIds = rosterOf(fresh);
        }

        await groupManager.acceptDistribution(distribution, {
          groupId: event.chat_id,
          // The server only relays a distribution whose epoch is the group's current one.
          epoch: event.group_epoch,
          // The relay verified event.sender_id against the socket user, and the pairwise
          // session just proved that user holds the ratchet that decrypted this.
          authenticatedSenderId: event.sender_id,
          memberIds,
        });

        // The key we were waiting for: stop asking, and retry what was waiting on it.
        rekeyTracker.resolve({
          groupId: event.chat_id,
          senderId: event.sender_id,
          epoch: event.group_epoch,
        });
        const waiting = [...awaitingKeyRef.current.entries()].filter(
          ([, entry]) =>
            entry.record.chat_id === event.chat_id &&
            entry.record.sender_id === event.sender_id &&
            entry.epoch === event.group_epoch &&
            entry.record.chat_id === activeChatIdRef.current,
        );
        for (const [id, entry] of waiting) {
          awaitingKeyRef.current.delete(id);
          const result = await decryptEnvelopeRef.current?.(entry.record);
          if (result?.kind === 'message') {
            setMessages((previous) => mergeMessages(previous, result.message));
          } else if (result?.kind === 'reaction') {
            setReactions((previous) => mergeReactions(previous, result.reaction));
          }
        }
      } catch (error) {
        // Nothing to show the user: this is key setup, not conversation. Log it so a
        // rejected distribution is diagnosable rather than silent.
        console.warn('Rejected a sender key distribution.', error);
      }
    },
    [authToken, bootstrap, groupManager, rekeyTracker, sessionManager],
  );

  /**
   * The group moved to a new epoch: start our chain for it and hand it to the current
   * members, over their pairwise sessions.
   *
   * The roster is re-read from the server first. The one we hold predates the change, and
   * distributing to it would hand the new key to someone who was just removed (the relay
   * would refuse it, but the right fix is not to try).
   */
  const handleMembershipChanged = useCallback(
    async (event: MembershipChangedEvent) => {
      if (!groupManager || !currentUser || !authToken) {
        return;
      }

      try {
        const fresh = await fetchBootstrap(apiUrl, authToken);
        setBootstrap(fresh);

        const chat = fresh.chats.find((candidate) => candidate.id === event.chat_id);
        if (!chat || chat.kind !== 'room') {
          return;
        }

        const distributions = await groupManager.startEpoch(
          chat.id,
          chat.membership_epoch,
          chat.members.map((member) => member.user_id),
        );
        for (const distribution of distributions) {
          sendMessage({
            type: 'sender_key',
            chat_id: chat.id,
            sender_id: currentUser.id,
            sender_device_id: deviceId ?? undefined,
            target_id: distribution.userId,
            group_epoch: chat.membership_epoch,
            ciphertext: distribution.ciphertext,
            sent_at: new Date().toISOString(),
          });
        }
      } catch (error) {
        // Not fatal: the first send in the new epoch starts the chain on demand, and the
        // server refuses group traffic until the epochs agree.
        console.warn('Could not rotate the group sender key.', error);
      }
    },
    [authToken, currentUser, deviceId, groupManager, sendMessage],
  );

  /**
   * A message could not be read for want of a sender key. Ask for it, within limits.
   *
   * Only the group's *current* epoch can be asked for: the server refuses requests for
   * any other, and a message from an earlier epoch needs a key we were never given. The
   * returned reason is what the bubble says.
   */
  const handleMissingKey = useCallback(
    (
      error: MissingSenderKey,
      record: ChatMessageEvent | ChatMessageRecord,
    ): NonNullable<DisplayMessage['failure']> => {
      const chat = bootstrapRef.current?.chats.find((candidate) => candidate.id === error.groupId);
      if (!currentUserId || !chat || chat.kind !== 'room' || error.epoch !== chat.membership_epoch) {
        return 'key_unavailable';
      }

      // Remember it so it can be retried when the key arrives. Bounded: oldest dropped.
      const waiting = awaitingKeyRef.current;
      waiting.delete(record.client_message_id);
      waiting.set(record.client_message_id, { record, epoch: error.epoch });
      while (waiting.size > 200) {
        const oldest = waiting.keys().next().value;
        if (oldest === undefined) break;
        waiting.delete(oldest);
      }

      const key = { groupId: error.groupId, senderId: error.senderId, epoch: error.epoch };
      const decision = rekeyTracker.noteMissing(key);
      if (decision === 'request') {
        const sent = sendMessage({
          type: 'sender_key_request',
          chat_id: error.groupId,
          sender_id: currentUserId,
          sender_device_id: deviceId ?? undefined,
          target_id: error.senderId,
          group_epoch: error.epoch,
          sent_at: new Date().toISOString(),
        });
        if (!sent) {
          // Not actually asked. Forget the attempt so a later message tries again.
          rekeyTracker.resolve(key);
        }
      }
      return decision === 'stalled' ? 'key_unavailable' : 'awaiting_key';
    },
    [currentUserId, deviceId, rekeyTracker, sendMessage],
  );

  /**
   * Someone asked us for our sender key again. We answer only if they are a current
   * member of the group *now*, per the server, and only for the group's current epoch;
   * the answer goes over their pairwise sessions like any other distribution.
   */
  const handleKeyRequest = useCallback(
    async (event: SenderKeyRequestEvent) => {
      if (!groupManager || !currentUser || !authToken || event.target_id !== currentUser.id) {
        return;
      }
      if (!responseThrottle.allow(event.sender_id, event.chat_id, event.group_epoch)) {
        return;
      }

      try {
        const fresh = await fetchBootstrap(apiUrl, authToken);
        setBootstrap(fresh);

        const chat = fresh.chats.find((candidate) => candidate.id === event.chat_id);
        const isMember = chat?.members.some((member) => member.user_id === event.sender_id);
        if (!chat || chat.kind !== 'room' || !isMember || chat.membership_epoch !== event.group_epoch) {
          return;
        }

        let distributions = await groupManager.distributeTo(chat.id, chat.membership_epoch, event.sender_id);
        if (distributions.length === 0) {
          // We have no chain for this epoch yet: starting it hands it to everyone.
          distributions = await groupManager.startEpoch(
            chat.id,
            chat.membership_epoch,
            chat.members.map((member) => member.user_id),
          );
        }

        for (const distribution of distributions) {
          sendMessage({
            type: 'sender_key',
            chat_id: chat.id,
            sender_id: currentUser.id,
            sender_device_id: deviceId ?? undefined,
            target_id: distribution.userId,
            group_epoch: chat.membership_epoch,
            ciphertext: distribution.ciphertext,
            sent_at: new Date().toISOString(),
          });
        }
      } catch (error) {
        console.warn('Could not answer a sender key request.', error);
      }
    },
    [authToken, currentUser, deviceId, groupManager, responseThrottle, sendMessage],
  );

  useEffect(() => {
    bootstrapRef.current = bootstrap;
    decryptEnvelopeRef.current = decryptEnvelope;
    acceptSenderKeyRef.current = acceptSenderKey;
    membershipChangedRef.current = handleMembershipChanged;
    keyRequestRef.current = handleKeyRequest;
    missingKeyRef.current = handleMissingKey;
    staleEpochRef.current = () => {
      // The server refused traffic keyed for an old membership: the group changed under
      // us. Re-read it and start the current epoch's chain, then the user can resend.
      if (activeChatId) {
        void handleMembershipChanged({
          type: 'membership_changed',
          chat_id: activeChatId,
          membership_epoch: 0,
        });
      }
    };
  }, [
    acceptSenderKey,
    activeChatId,
    bootstrap,
    decryptEnvelope,
    handleKeyRequest,
    handleMembershipChanged,
    handleMissingKey,
  ]);

  /**
   * Decrypt whatever history we hold. Re-runs once the session is ready, so messages
   * that first rendered as locked placeholders resolve in place.
   */
  useEffect(() => {
    if (!historyRecords.length || !sessionManager) {
      return;
    }

    let isActive = true;

    void Promise.all(historyRecords.map((record) => decryptEnvelope(record))).then((results) => {
      const resolved = results.filter((entry) => entry !== null);
      if (!isActive) return;

      // Fold through mergeMessages so live messages that arrived while we were
      // decrypting are preserved rather than overwritten.
      setMessages((previousMessages) =>
        resolved
          .filter((entry) => entry.kind === 'message')
          .map((entry) => entry.message)
          .reduce(mergeMessages, previousMessages),
      );

      setReactions((previousReactions) =>
        resolved
          .filter((entry) => entry.kind === 'reaction')
          .map((entry) => entry.reaction)
          .reduce(mergeReactions, previousReactions),
      );
    });

    return () => {
      isActive = false;
    };
  }, [decryptEnvelope, historyRecords, sessionManager]);

  /**
   * Feed decrypted plaintext into the local search index.
   *
   * The server only ever holds ciphertext, so this is the only place a search
   * over message text can happen at all.
   */
  useEffect(() => {
    if (!activeChatId || !messages.length) {
      return;
    }
    indexChatMessages(activeChatId, messages);
  }, [activeChatId, messages]);

  /**
   * Keep the published one-time prekey pool topped up.
   *
   * Each inbound handshake consumes one. If the pool empties, X3DH still works but
   * drops its DH4 term, so the first message of a new conversation loses some of its
   * forward secrecy until the ratchet turns.
   */
  useEffect(() => {
    if (!authToken || !cryptoStore || !deviceId) {
      return;
    }

    let isActive = true;

    void (async () => {
      try {
        const count = await fetchPrekeyCount(apiUrl, authToken, deviceId);
        if (!isActive || !count.should_replenish) {
          return;
        }
        const preKeys = await replenishOneTimePreKeys(cryptoStore);
        if (isActive) {
          await uploadOneTimePreKeys(apiUrl, authToken, deviceId, preKeys);
        }
      } catch (error) {
        // Not fatal: the handshake degrades rather than failing outright.
        console.warn('Unable to replenish one-time prekeys.', error);
      }
    })();

    return () => {
      isActive = false;
    };
  }, [authToken, cryptoStore, deviceId]);

  /** Broadcast typing state, debounced back to idle after a pause. */
  useEffect(() => {
    if (!activeChat || !currentUser || !peer) {
      return;
    }

    const emitTyping = (isTyping: boolean) =>
      sendMessage({
        type: 'typing',
        chat_id: activeChat.id,
        sender_id: currentUser.id,
        target_id: peer.user_id,
        is_typing: isTyping,
      });

    if (!draft.trim()) {
      emitTyping(false);
      return;
    }

    emitTyping(true);

    if (typingTimeoutRef.current !== null) {
      window.clearTimeout(typingTimeoutRef.current);
    }
    typingTimeoutRef.current = window.setTimeout(() => emitTyping(false), 900);

    return () => {
      if (typingTimeoutRef.current !== null) {
        window.clearTimeout(typingTimeoutRef.current);
      }
    };
  }, [activeChat, currentUser, draft, peer, sendMessage]);

  /** ⌘K / Ctrl+K (or `/`) opens search, Escape closes what is open. */
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;

      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setIsSearchOpen((isOpen) => !isOpen);
        return;
      }

      if (event.key === '/' && !isEditing) {
        event.preventDefault();
        setIsSearchOpen(true);
        return;
      }

      if (event.key === 'Escape') {
        setIsSidebarOpen(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  async function prepareVault(tokenData: WalkerChatTokenResponse) {
    setPendingTokenData(tokenData);
    const stableName = accountVaultDatabaseName(tokenData.user_id);
    const hasStableVault = await CryptoStore.hasVault(stableName);
    const legacyName = legacyVaultDatabaseNameFor(tokenData.username, tokenData.user_id);
    const hasLegacyVault = !hasStableVault && legacyName !== stableName
      ? await CryptoStore.hasVault(legacyName)
      : false;
    setVaultDatabaseName(stableName);
    setLegacyVaultDatabaseName(hasLegacyVault ? legacyName : null);
    setVaultIsNew(!hasStableVault && !hasLegacyVault);
    setAuthFlow('vault');
  }

  const handleSignIn = async (username: string, password: string) => {
    setSigningInUsername(username);
    setAuthError(null);
    clearToasts();

    try {
      const tokenData = await login(apiUrl, username, password);
      await prepareVault(tokenData);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Unable to sign in.');
    } finally {
      setSigningInUsername(null);
    }
  };

  const handleGoogleSignIn = async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      await startGoogleSignIn();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Unable to start Google sign-in.');
      setAuthBusy(false);
    }
  };

  const handleCreateSupabaseAccount = async (profile: { username: string; display_name: string }) => {
    if (!pendingSupabaseToken) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const tokenData = await onboardSupabaseAccount(apiUrl, pendingSupabaseToken, profile);
      await prepareVault(tokenData);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Unable to create your account.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLinkExistingAccount = async (credentials: { username: string; password: string }) => {
    if (!pendingSupabaseToken) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const tokenData = await linkExistingAccount(apiUrl, pendingSupabaseToken, credentials);
      await prepareVault(tokenData);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Unable to link this account.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVaultUnlock = async (vaultPassphrase: string) => {
    if (!pendingTokenData) return;
    setAuthBusy(true);
    setAuthError(null);
    let openedStore: CryptoStore | null = null;
    let legacyStore: CryptoStore | null = null;
    try {
      if (authToken && authToken !== pendingTokenData.access_token) {
        try {
          await logout(apiUrl, authToken);
        } catch {
          // An old account token can expire while switching identities.
        }
      }
      activeSessionManager.current?.close();
      sessionManager?.close();
      cryptoStore?.close();
      setSessionManager(null);
      setGroupManager(null);
      setCryptoStore(null);
      setWsTicket(null);

      const tokenData = pendingTokenData;
      if (!vaultDatabaseName) throw new Error('The local vault location is unavailable.');
      if (legacyVaultDatabaseName) {
        legacyStore = await CryptoStore.unlock(vaultPassphrase, {
          databaseName: legacyVaultDatabaseName,
          deferVaultUpgrade: true,
        });
        const legacyIdentity = await legacyStore.loadIdentity();
        if (!legacyIdentity) {
          throw new Error('This older vault has no identity key and remains unchanged.');
        }
        let matchingDevice: Awaited<ReturnType<typeof fetchDevices>>[number] | undefined;
        try {
          const legacyDeviceId = await legacyStore.storedDeviceId();
          if (!legacyDeviceId) {
            throw new Error('This older vault has no registered device id and remains unchanged.');
          }
          const registeredDevices = await fetchDevices(
            apiUrl,
            tokenData.user_id,
            tokenData.access_token,
          );
          matchingDevice = registeredDevices.find(
            (device) =>
              device.device_id === legacyDeviceId &&
              device.identity_key === toBase64(legacyIdentity.publicKey),
          );
        } finally {
          wipe(legacyIdentity.privateKey);
        }
        if (!matchingDevice) {
          throw new Error(
            'This older vault could not be matched to a device on this WalkerChat account. Its data is untouched. You can start a separate device vault.',
          );
        }
        openedStore = await legacyStore.migrateToAccount(
          vaultDatabaseName,
          tokenData.user_id,
        );
        legacyStore.close();
        legacyStore = null;
      } else {
        openedStore = await CryptoStore.unlock(vaultPassphrase, {
          databaseName: vaultDatabaseName,
          accountId: tokenData.user_id,
        });
      }

      const store = openedStore;
      if (!store) throw new Error('The local vault could not be opened.');
      const bootstrapped = await bootstrapIdentity(store);
      setDeviceId(bootstrapped.deviceId);

      if (bootstrapped.publish) {
        const published = await publishKeys(
          apiUrl,
          tokenData.access_token,
          bootstrapped.publish,
        );
        setDeviceRowId(published.device_row_id);
      } else {
        // Already registered: ask the server which row this installation is.
        const devices = await fetchDevices(apiUrl, tokenData.user_id, tokenData.access_token);
        setDeviceRowId(
          devices.find((device) => device.device_id === bootstrapped.deviceId)
            ?.device_row_id ?? null,
        );
      }

      setCryptoStore(store);
      const sessions = new SessionManager({
        store,
        identity: bootstrapped.identity,
        fetchBundle: (peerId) => claimPrekeyBundle(apiUrl, peerId, tokenData.access_token),
        onIdentityChange: ({ peerId }) => {
          // The only defence against a server swapping keys is telling the user.
          setChangedPeerIds((previous) => new Set(previous).add(peerId));
          pushToast(
            'This contact’s safety number changed. Verify it before trusting this chat.',
          );
        },
      });

      setSessionManager(sessions);
      setGroupManager(
        new GroupSessionManager({ store, sessions, selfId: tokenData.user_id }),
      );

      setAuthToken(tokenData.access_token);
      setSelectedUserId(tokenData.user_id);
      setPendingTokenData(null);
      setPendingSupabaseToken(null);
      setAuthFlow('signed_out');
      setDraft('');
      setTypingUserId(null);
      openedStore = null;
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Unable to unlock your local vault.');
      openedStore?.close();
    } finally {
      legacyStore?.close();
      setAuthBusy(false);
    }
  };

  const handleStartFreshVault = async () => {
    if (!vaultDatabaseName) return;
    if (await CryptoStore.hasVault(vaultDatabaseName)) {
      setAuthError('A vault already exists in this account namespace. It was left unchanged.');
      return;
    }
    setLegacyVaultDatabaseName(null);
    setVaultIsNew(true);
    setAuthError(null);
  };

  const clearUnlockedClientState = () => {
    activeSessionManager.current?.close();
    sessionManager?.close();
    cryptoStore?.close();
    activeApplicationToken.current = null;
    activeApplicationUserId.current = null;
    activeCryptoStore.current = null;
    activeSessionManager.current = null;
    clearToasts();
    clearSearchIndex();
    setAuthToken(null);
    setWsTicket(null);
    setSessionManager(null);
    setGroupManager(null);
    setCryptoStore(null);
    setDeviceId(null);
    setDeviceRowId(null);
    setBootstrap(null);
    setBootstrapState('signed_out');
    setSelectedUserId(null);
    setActiveChatId(null);
    setMessages([]);
    setHistoryRecords([]);
    setReactions([]);
    setReplyTo(null);
    setHistoryState('idle');
    setDraft('');
    setTypingUserId(null);
    setLightboxImage(null);
    setIsNewChatOpen(false);
    setIsSafetyNumberOpen(false);
    setIsSearchOpen(false);
    setIsSidebarOpen(false);
    setChangedPeerIds(new Set());
  };

  const handleVaultLock = () => {
    if (!authToken || !selectedUserId) return;
    const tokenData: WalkerChatTokenResponse = {
      access_token: authToken,
      token_type: 'bearer',
      user_id: selectedUserId,
      username: currentUser?.username,
      display_name: currentUser?.display_name,
    };
    clearUnlockedClientState();
    setPendingTokenData(tokenData);
    setPendingSupabaseToken(null);
    setVaultDatabaseName(accountVaultDatabaseName(selectedUserId));
    setLegacyVaultDatabaseName(null);
    setVaultIsNew(false);
    setAuthFlow('vault');
    setAuthError(null);
  };

  const handleSignOut = async () => {
    let signOutError: string | null = null;
    try {
      if (authToken) {
        await logout(apiUrl, authToken);
      }
    } catch {
      signOutError = 'Your local WalkerChat token could not be revoked right now.';
    }
    try {
      await signOutSupabase();
    } catch {
      signOutError = 'Google sign-out could not be completed. Please try again.';
    } finally {
      clearUnlockedClientState();
      setPendingTokenData(null);
      setPendingSupabaseToken(null);
      setAuthFlow('signed_out');
      setAuthError(signOutError);
    }
  };

  /**
   * Encrypt a plaintext for the open thread.
   *
   * The session layer establishes the X3DH session on first use and ratchets from then
   * on, so callers no longer hold a key at all.
   */
  /**
   * Encrypt for a chat, producing one envelope per recipient device.
   *
   * The "*" key marks a group message: Sender Keys produce a single ciphertext for the
   * whole membership, whereas the pairwise ratchet needs one per installation.
   */
  const encryptForChat = async (
    plaintext: string,
  ): Promise<Record<string, string> | null> => {
    if (!sessionManager || !activeChat || !currentUser) {
      pushToast('The secure session is not ready yet.');
      return null;
    }

    try {
      if (activeChat.kind === 'room') {
        if (!groupManager) {
          pushToast('The secure session is not ready yet.');
          return null;
        }

        const memberIds = activeChat.members.map((member) => member.user_id);
        const { message, distributions } = await groupManager.encrypt(
          activeChat.id,
          activeChat.membership_epoch,
          memberIds,
          plaintext,
        );

        // Hand each member's *device* our sender key over its pairwise session. These
        // are relayed, never stored. A device that cannot read one simply ignores it.
        for (const distribution of distributions) {
          sendMessage({
            type: 'sender_key',
            chat_id: activeChat.id,
            sender_id: currentUser.id,
            sender_device_id: deviceId ?? undefined,
            target_id: distribution.userId,
            group_epoch: activeChat.membership_epoch,
            ciphertext: distribution.ciphertext,
            sent_at: new Date().toISOString(),
          });
        }

        return { '*': message };
      }

      if (!peer) {
        pushToast('The secure session is not ready yet.');
        return null;
      }

      const envelopes = await sessionManager.encryptForUser(peer.user_id, plaintext);

      // Our own other installations get a copy too, so the conversation is readable
      // everywhere we are signed in. Our own device is excluded: we cannot decrypt
      // what we encrypted to ourselves, and the local sent log covers it.
      const ownEnvelopes = await sessionManager.encryptForUser(currentUser.id, plaintext, {
        excludeDeviceRowId: deviceRowId ?? undefined,
      });

      const combined = { ...envelopes, ...ownEnvelopes };
      if (Object.keys(combined).length === 0) {
        pushToast('That contact has no devices able to receive messages yet.');
        return null;
      }
      return combined;
    } catch (error) {
      pushToast(
        error instanceof Error
          ? error.message
          : 'The secure session could not be established for this chat.',
      );
      return null;
    }
  };

  /** Encrypt, send, and optimistically render one message. */
  const sendEncryptedMessage = async (
    caption: string,
    attachment?: AttachmentDescriptor,
    replyRef?: ReplyRef,
  ): Promise<boolean> => {
    if (!activeChat || !currentUser || !peer) {
      return false;
    }

    const plaintext = encodeMessagePayload(caption, attachment, replyRef);
    const envelopes = await encryptForChat(plaintext);
    if (!envelopes) {
      return false;
    }

    const clientMessageId = crypto.randomUUID();
    // Keep our own plaintext: it is the only way this message is readable to us again
    // after a reload, because we cannot decrypt what we encrypted to the peer.
    await cryptoStore?.saveOutgoingMessage(clientMessageId, activeChat.id, plaintext);

    const outboundMessage: ChatMessageEvent = {
      type: 'chat_message',
      chat_id: activeChat.id,
      client_message_id: clientMessageId,
      sender_id: currentUser.id,
      sender_device_id: deviceId ?? undefined,
      target_id: peer.user_id,
      envelopes,
      group_epoch: groupEpochOf(activeChat),
      is_media: Boolean(attachment),
      sent_at: new Date().toISOString(),
    };

    setMessages((previousMessages) =>
      mergeMessages(
        previousMessages,
        createOptimisticDisplayMessage(caption, outboundMessage, attachment, replyRef),
      ),
    );

    if (!sendMessage(outboundMessage)) {
      pushToast('The socket is not connected yet. Reconnect and send again.');
      return false;
    }

    sendMessage({
      type: 'typing',
      chat_id: activeChat.id,
      sender_id: currentUser.id,
      target_id: peer.user_id,
      is_typing: false,
    });

    return true;
  };

  const handleSend = async () => {
    const trimmedDraft = draft.trim();
    if (!trimmedDraft || !activeChat || !currentUser || !peer) {
      return;
    }

    try {
      const replyRef = replyTo ? buildReplyRef(replyTo) : undefined;
      if (await sendEncryptedMessage(trimmedDraft, undefined, replyRef)) {
        setDraft('');
        setReplyTo(null);
      }
    } catch (error) {
      console.error('Secure send failed.', error);
      pushToast(error instanceof Error ? error.message : 'Secure send failed.');
    }
  };

  /**
   * Add or remove one reaction.
   *
   * It goes out as an ordinary encrypted message, so the server records that
   * something was sent but never learns which message was reacted to, nor with
   * what. The cost is one stored row per reaction and per undo.
   */
  const handleToggleReaction = async (message: DisplayMessage, emoji: string) => {
    if (!activeChat || !currentUser || !peer) {
      return;
    }

    const alreadyMine = (reactionsByMessageId.get(message.id) ?? []).some(
      (tally) => tally.emoji === emoji && tally.userIds.includes(currentUser.id),
    );
    const action = alreadyMine ? 'remove' : 'add';

    try {
      const envelopes = await encryptForChat(encodeReactionPayload(message.id, emoji, action));
      if (!envelopes) {
        return;
      }

      const clientMessageId = crypto.randomUUID();
      const sentAt = new Date().toISOString();

      const sent = sendMessage({
        type: 'chat_message',
        chat_id: activeChat.id,
        client_message_id: clientMessageId,
        sender_id: currentUser.id,
        sender_device_id: deviceId ?? undefined,
        target_id: peer.user_id,
        envelopes,
        group_epoch: groupEpochOf(activeChat),
        is_media: false,
        sent_at: sentAt,
      } satisfies ChatMessageEvent);

      if (!sent) {
        pushToast('The socket is not connected yet. Reconnect and react again.');
        return;
      }

      // Render immediately; the echo carries the same client id, and
      // mergeReactions keeps the pair from double-counting.
      setReactions((previousReactions) =>
        mergeReactions(previousReactions, {
          id: clientMessageId,
          targetMessageId: message.id,
          senderId: currentUser.id,
          emoji,
          action,
          sentAt,
        }),
      );
    } catch (error) {
      console.error('Reaction send failed.', error);
      pushToast(error instanceof Error ? error.message : 'Unable to send that reaction.');
    }
  };

  /**
   * Encrypt a photo in the browser, upload the ciphertext, then send a message
   * carrying the (also encrypted) attachment descriptor. The backend stores
   * bytes it cannot read.
   */
  const handleSendAttachment = async (file: File) => {
    if (!activeChat || !currentUser || !peer || !authToken) {
      return;
    }

    if (!sessionManager) {
      pushToast('The secure session is not ready yet.');
      return;
    }

    setIsUploadingPhoto(true);

    try {
      // The image gets its own random content key; the descriptor carrying it is then
      // sent inside the ratcheted message below.
      const attachment = await encryptAndUploadAttachment(apiUrl, activeChat.id, authToken, file);

      if (await sendEncryptedMessage(draft.trim(), attachment)) {
        setDraft('');
      }
    } catch (error) {
      console.error('Encrypted attachment send failed.', error);
      pushToast(error instanceof Error ? error.message : 'Unable to send that attachment.');
    } finally {
      setIsUploadingPhoto(false);
    }
  };

  const handleStartCall = async (media: CallMediaKind) => {
    if (!activeChat || activeChat.kind !== 'direct' || !peer) {
      pushToast('Select a direct chat before starting a call.');
      return;
    }

    if (!isSocketOpen) {
      pushToast('The secure socket is not connected, so a call cannot be placed.');
      return;
    }

    await call.startCall(media, { chatId: activeChat.id, peerId: peer.user_id });
  };

  /** Sidebar rows, with the newest decrypted line as the preview. */
  const conversations = useMemo<ConversationSummary[]>(() => {
    if (!bootstrap || !currentUser) return [];

    return bootstrap.chats.map((chat) => {
      const chatPeer = chat.members.find((member) => member.user_id !== currentUser.id);
      const isActiveThread = chat.id === activeChatId;
      const latest = isActiveThread ? messages[messages.length - 1] : undefined;

      const preview = latest
        ? `${latest.senderId === currentUser.id ? 'You: ' : ''}${
            latest.attachment && !latest.body ? 'Photo' : latest.body
          }`
        : chat.summary;

      return {
        chat,
        peerName: chatPeer?.display_name ?? chat.name,
        peerInitials: chatPeer?.initials ?? '',
        presence: chatPeer
          ? (presenceByUserId[chatPeer.user_id] ?? chatPeer.presence_state)
          : 'offline',
        preview,
        lastActivityAt: latest?.sentAt ?? null,
        // Threads other than the open one are not streamed, so there is no
        // honest unread count to show yet.
        unreadCount: 0,
      };
    });
  }, [activeChatId, bootstrap, currentUser, messages, presenceByUserId]);

  if (authFlow === 'onboarding') {
    return (
      <>
        <AuthOnboarding
          busy={authBusy}
          error={authError}
          onCreate={(profile) => void handleCreateSupabaseAccount(profile)}
          onLinkExisting={(credentials) => void handleLinkExistingAccount(credentials)}
          onSignOut={() => void handleSignOut()}
        />
        <Toaster />
      </>
    );
  }

  if (authFlow === 'vault' && pendingTokenData) {
    return (
      <>
        <VaultUnlock
          isNewVault={vaultIsNew}
          isLegacyVault={legacyVaultDatabaseName !== null}
          busy={authBusy}
          error={authError}
          onUnlock={(passphrase) => void handleVaultUnlock(passphrase)}
          onStartFresh={() => void handleStartFreshVault()}
          onSignOut={() => void handleSignOut()}
        />
        <Toaster />
      </>
    );
  }

  if (!authToken || bootstrapState === 'signed_out') {
    return (
      <>
        <SignIn
          pendingUsername={signingInUsername}
          isSigningIn={signingInUsername !== null || authBusy}
          onSignIn={(username, password) => void handleSignIn(username, password)}
          onGoogleSignIn={() => void handleGoogleSignIn()}
          error={authError}
        />
        <Toaster />
      </>
    );
  }

  if (bootstrapState === 'loading') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <Logo className="h-11 w-11 animate-sheen" />
        <p className="text-[13px] text-ink-muted">Restoring your encrypted workspace…</p>
      </div>
    );
  }

  if (bootstrapState === 'error' || !bootstrap || !currentUser) {
    return (
      <>
        <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-danger/30 bg-danger-soft text-lg font-semibold text-danger">
            !
          </span>
          <div>
            <h1 className="text-[15px] font-semibold">Workspace unavailable</h1>
            <p className="mt-2 max-w-sm text-[13px] leading-6 text-ink-muted">
              The bootstrap data could not be loaded. Check that the FastAPI backend is
              running on {apiUrl}, then sign in again.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="mt-1 rounded-field border border-line bg-raised px-4 py-2 text-sm font-medium transition-colors hover:border-line-strong"
          >
            Back to sign in
          </button>
        </div>
        <Toaster />
      </>
    );
  }

  if (!activeChat) {
    return (
      <>
        <EmptyWorkspace
          displayName={currentUser.display_name}
          onFindPeople={() => setIsNewChatOpen(true)}
          onLock={handleVaultLock}
          onSignOut={() => void handleSignOut()}
        />
        <NewChatDialog
          open={isNewChatOpen}
          onClose={() => setIsNewChatOpen(false)}
          onSearch={async (query) => (authToken ? searchUsers(apiUrl, authToken, query) : [])}
          onLoadContacts={async () => (authToken ? fetchContacts(apiUrl, authToken) : { contacts: [], requests: [], blocked: [] })}
          onRequestContact={async (userId) => { if (authToken) await sendContactRequest(apiUrl, authToken, userId); }}
          onRespondContact={async (requestId, action) => { if (authToken) await respondContactRequest(apiUrl, authToken, requestId, action); }}
          onBlockContact={async (userId) => { if (authToken) await blockContact(apiUrl, authToken, userId); }}
          onUnblockContact={async (userId) => { if (authToken) await unblockContact(apiUrl, authToken, userId); }}
          onRemoveContact={async (userId) => { if (authToken) await removeContact(apiUrl, authToken, userId); }}
          onCreate={async ({ type, name, memberIds }) => {
            if (!authToken) return;
            try {
              const created = await createChat(apiUrl, authToken, {
                type,
                name,
                member_ids: memberIds,
              });
              const updated = await fetchBootstrap(apiUrl, authToken);
              setBootstrap(updated);
              setActiveChatId(created.chat_id);
              setIsNewChatOpen(false);
            } catch (error) {
              pushToast(error instanceof Error ? error.message : 'Unable to start conversation.');
            }
          }}
        />
        <Toaster />
      </>
    );
  }

  const peerPresence = peer
    ? (presenceByUserId[peer.user_id] ?? peer.presence_state)
    : 'offline';

  const onlineMemberCount = activeChat.members.filter(
    (member) => (presenceByUserId[member.user_id] ?? member.presence_state) === 'online',
  ).length;

  return (
    <div className="flex h-full overflow-hidden">
      {/* Scrim for the mobile slide-over. */}
      {isSidebarOpen ? (
        <div
          role="presentation"
          onClick={() => setIsSidebarOpen(false)}
          className="fixed inset-0 z-30 animate-fade bg-black/50 backdrop-blur-[2px] lg:hidden"
        />
      ) : null}

      <aside
        className={clsx(
          'fixed inset-y-0 left-0 z-40 w-[19rem] max-w-[85vw] border-r border-line transition-transform duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]',
          'lg:static lg:z-auto lg:w-[19rem] lg:translate-x-0',
          isSidebarOpen ? 'translate-x-0 shadow-pop' : '-translate-x-full lg:shadow-none',
        )}
      >
        <Sidebar
          currentUser={currentUser}
          currentUserRole={activeChat?.members.find((member) => member.user_id === currentUser.id)?.role}
          conversations={conversations}
          activeChatId={activeChatId}
          isSocketOpen={isSocketOpen}
          onSelectChat={(chatId) => {
            setActiveChatId(chatId);
            setIsSidebarOpen(false);
          }}
          onOpenSearch={() => setIsSearchOpen(true)}
          onNewChat={() => setIsNewChatOpen(true)}
          onLock={handleVaultLock}
          onSignOut={() => void handleSignOut()}
          onClose={() => setIsSidebarOpen(false)}
        />
      </aside>

      <main className="flex min-w-0 flex-1 flex-col bg-canvas">
        <ChatHeader
          chat={activeChat}
          peer={peer}
          peerPresence={peerPresence}
          connectionState={connectionState}
          isSecure={Boolean(sessionManager)}
          verification={safetyNumber.state}
          onOpenSafetyNumber={() => setIsSafetyNumberOpen(true)}
          isPeerTyping={typingUserId === peer?.user_id}
          canCall={activeChat?.kind === 'direct' && Boolean(peer) && !call.isCallActive && isSocketOpen}
          onlineCount={onlineMemberCount}
          onStartCall={(media) => void handleStartCall(media)}
          onOpenSidebar={() => setIsSidebarOpen(true)}
          canManageGroup={activeChat.kind === 'room' && ['OWNER', 'ADMIN'].includes(activeChat.members.find((member) => member.user_id === currentUser.id)?.role ?? '')}
          onManageGroup={() => setIsGroupSettingsOpen(true)}
        />

        <MessageList
          messages={messages}
          currentUser={currentUser}
          peer={peer}
          isPeerTyping={typingUserId === peer?.user_id}
          historyState={historyState}
          reactionsByMessageId={reactionsByMessageId}
          apiUrl={apiUrl}
          authToken={authToken}
          onOpenImage={(url, name) => setLightboxImage({ url, name })}
          onReply={setReplyTo}
          onToggleReaction={(message, emoji) => void handleToggleReaction(message, emoji)}
        />

        <Composer
          draft={draft}
          onDraftChange={setDraft}
          onSend={() => void handleSend()}
          onSendAttachment={(file) => void handleSendAttachment(file)}
          onAttachmentError={pushToast}
          isSecure={Boolean(sessionManager)}
          isUploading={isUploadingPhoto}
          isSocketOpen={isSocketOpen}
          peerName={peer?.display_name ?? activeChat.name}
          replyTo={replyTo}
          replyAuthorName={
            replyTo?.senderId === currentUser.id
              ? currentUser.display_name
              : (peer?.display_name ?? 'this thread')
          }
          onCancelReply={() => setReplyTo(null)}
        />
      </main>

      <CallOverlay
        status={call.status}
        connectionNotice={iceNotice}
        mediaKind={call.mediaKind}
        peerName={callPeer?.display_name ?? 'Peer'}
        peerInitials={callPeer?.initials}
        localStream={call.localStream}
        remoteStream={call.remoteStream}
        incomingCall={call.incomingCall}
        isMuted={call.isMuted}
        isCameraOff={call.isCameraOff}
        onAccept={() => void call.acceptCall()}
        onReject={call.rejectCall}
        onHangUp={call.hangUp}
        onToggleMute={call.toggleMute}
        onToggleCamera={call.toggleCamera}
      />

      <CommandPalette
        isOpen={isSearchOpen}
        chats={bootstrap.chats}
        users={bootstrap.users}
        currentUser={currentUser}
        onClose={() => setIsSearchOpen(false)}
        onSelectChat={(chatId) => {
          setActiveChatId(chatId);
          setIsSidebarOpen(false);
        }}
      />

      <Lightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
      <NewChatDialog
        open={isNewChatOpen}
        onClose={() => setIsNewChatOpen(false)}
        onSearch={async (query) => (authToken ? searchUsers(apiUrl, authToken, query) : [])}
        onLoadContacts={async () => (authToken ? fetchContacts(apiUrl, authToken) : { contacts: [], requests: [], blocked: [] })}
        onRequestContact={async (userId) => { if (authToken) await sendContactRequest(apiUrl, authToken, userId); }}
        onRespondContact={async (requestId, action) => { if (authToken) await respondContactRequest(apiUrl, authToken, requestId, action); }}
        onBlockContact={async (userId) => { if (authToken) await blockContact(apiUrl, authToken, userId); }}
        onUnblockContact={async (userId) => { if (authToken) await unblockContact(apiUrl, authToken, userId); }}
        onRemoveContact={async (userId) => { if (authToken) await removeContact(apiUrl, authToken, userId); }}
        onCreate={async ({ type, name, memberIds }) => {
          if (!authToken) return;
          try {
            const created = await createChat(apiUrl, authToken, {
              type,
              name,
              member_ids: memberIds,
            });
            // Re-fetch rather than patching state: the server decides the final
            // membership, and a direct chat may resolve to an existing thread.
            setBootstrap(await fetchBootstrap(apiUrl, authToken));
            setActiveChatId(created.chat_id);
            setIsNewChatOpen(false);
          } catch (error) {
            pushToast(error instanceof Error ? error.message : 'Unable to create that chat.');
          }
        }}
      />
      {isGroupSettingsOpen && activeChat?.kind === 'room' ? (
        <GroupSettingsDialog
          chat={activeChat}
          currentUserId={currentUser.id}
          onClose={() => setIsGroupSettingsOpen(false)}
          onLoadContacts={async () => (authToken ? fetchContacts(apiUrl, authToken) : { contacts: [], requests: [], blocked: [] })}
          onRename={async (name) => { if (!authToken) return; await renameGroup(apiUrl, authToken, activeChat.id, name); setBootstrap(await fetchBootstrap(apiUrl, authToken)); }}
          onAdd={async (userId) => { if (!authToken) return; await addGroupMember(apiUrl, authToken, activeChat.id, userId); setBootstrap(await fetchBootstrap(apiUrl, authToken)); }}
          onRemove={async (userId) => { if (!authToken) return; await removeGroupMember(apiUrl, authToken, activeChat.id, userId); setBootstrap(await fetchBootstrap(apiUrl, authToken)); }}
        />
      ) : null}
      <SafetyNumberDialog
        open={isSafetyNumberOpen}
        peerName={peer?.display_name ?? 'this contact'}
        safetyNumber={safetyNumber}
        onClose={() => setIsSafetyNumberOpen(false)}
      />
      <Toaster />
    </div>
  );
};

export default App;
