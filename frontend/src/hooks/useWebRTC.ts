import { useCallback, useEffect, useRef, useState } from 'react';
import type { CallMediaKind, WebRtcSignalType } from '../types/chat';

/**
 * One-to-one calling over native RTCPeerConnection.
 *
 * Signaling is delegated to the caller via `sendSignal` — this hook never
 * touches the network itself. Media stays peer-to-peer and never reaches the
 * backend; only SDP and ICE candidates are relayed.
 *
 * This replaces an earlier simple-peer implementation. simple-peer expects a
 * Node `global` that Vite does not define, and the previous hook also tore down
 * the connection on every stream change because its unmount cleanup depended on
 * the stream state.
 */

export type CallStatus =
  | 'idle'
  | 'dialing'
  | 'ringing'
  | 'connecting'
  | 'active'
  | 'ended'
  | 'error';

/** The conversation and person a call belongs to, fixed for the life of the call. */
export type CallRoute = { chatId: string; peerId: string };

export type OutboundSignal = {
  chat_id: string;
  target_id: string;
  type: WebRtcSignalType;
  call_id: string;
  media: CallMediaKind;
  payload: Record<string, unknown>;
};

export type IncomingCall = {
  callId: string;
  media: CallMediaKind;
  offer: RTCSessionDescriptionInit;
  fromUserId: string;
};

type UseWebRTCOptions = {
  sendSignal: (signal: OutboundSignal) => boolean;
  iceServers: RTCIceServer[];
  socketOpen: boolean;
  onError?: (message: string) => void;
};

const mediaConstraints = (media: CallMediaKind): MediaStreamConstraints => ({
  audio: true,
  video: media === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
});

const RING_TIMEOUT_MS = 45_000;

const describeMediaError = (error: unknown): string => {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') {
      return 'Media access was denied. Allow microphone and, for video, camera access in the browser.';
    }
    if (error.name === 'NotFoundError') {
      return 'No camera or microphone was found on this device.';
    }
    if (error.name === 'NotReadableError') {
      return 'Your camera or microphone is already in use by another application.';
    }
  }
  return 'Unable to access the requested microphone or camera.';
};

export const useWebRTC = ({ sendSignal, iceServers, socketOpen, onError }: UseWebRTCOptions) => {
  const [status, setStatus] = useState<CallStatus>('idle');
  const [mediaKind, setMediaKind] = useState<CallMediaKind>('video');
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [incomingCall, setIncomingCall] = useState<IncomingCall | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);

  const peerRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const callIdRef = useRef<string | null>(null);
  // Candidates can arrive before the remote description is applied; applying
  // one early throws, so they are queued until the description lands.
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const pendingCallIdRef = useRef<string | null>(null);
  const incomingCallRef = useRef<IncomingCall | null>(null);
  const generationRef = useRef(0);
  const disconnectTimerRef = useRef<number | null>(null);
  const mediaKindRef = useRef<CallMediaKind>('video');
  // The ref drives signaling and is cleared on teardown; the state only labels the
  // overlay, so it survives to name the peer on a "Call failed" screen.
  const routeRef = useRef<CallRoute | null>(null);
  const [callRoute, setCallRoute] = useState<CallRoute | null>(null);

  // Keeping these in refs means the teardown callback never goes stale and the
  // unmount effect does not re-run whenever a stream changes.
  const sendSignalRef = useRef(sendSignal);
  const iceServersRef = useRef(iceServers);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    sendSignalRef.current = sendSignal;
    iceServersRef.current = iceServers;
    onErrorRef.current = onError;
  }, [iceServers, onError, sendSignal]);

  const send = useCallback(
    (signal: Omit<OutboundSignal, 'chat_id' | 'target_id'>, route = routeRef.current) =>
      route !== null &&
      sendSignalRef.current({ ...signal, chat_id: route.chatId, target_id: route.peerId }),
    [],
  );

  const stopLocalMedia = useCallback(() => {
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
  }, []);

  const teardown = useCallback(
    (nextStatus: CallStatus) => {
      generationRef.current += 1;
      if (disconnectTimerRef.current !== null) window.clearTimeout(disconnectTimerRef.current);
      disconnectTimerRef.current = null;
      if (peerRef.current) {
        peerRef.current.onicecandidate = null;
        peerRef.current.ontrack = null;
        peerRef.current.onconnectionstatechange = null;
        peerRef.current.close();
        peerRef.current = null;
      }

      stopLocalMedia();
      setRemoteStream(null);
      setIncomingCall(null);
      incomingCallRef.current = null;
      setIsMuted(false);
      setIsCameraOff(false);
      callIdRef.current = null;
      routeRef.current = null;
      pendingCandidatesRef.current = [];
      pendingCallIdRef.current = null;
      setStatus(nextStatus);
    },
    [stopLocalMedia],
  );

  const fail = useCallback(
    (message: string) => {
      // Once a peer connection exists the other side may know about this call.
      if (peerRef.current && callIdRef.current) {
        send({ type: 'webrtc_hangup', call_id: callIdRef.current, media: mediaKindRef.current, payload: {} });
      }
      onErrorRef.current?.(message);
      teardown('error');
    },
    [send, teardown],
  );

  useEffect(() => {
    if (!socketOpen && (callIdRef.current || incomingCallRef.current)) {
      fail('The signaling connection closed. Please start the call again.');
    }
  }, [socketOpen, fail]);

  const createPeerConnection = useCallback(
    (callId: string, media: CallMediaKind, stream: MediaStream) => {
      const peer = new RTCPeerConnection({ iceServers: iceServersRef.current });

      stream.getTracks().forEach((track) => peer.addTrack(track, stream));

      peer.onicecandidate = (event) => {
        if (!event.candidate) {
          return;
        }
        send({
          type: 'webrtc_ice',
          call_id: callId,
          media,
          payload: { candidate: event.candidate.toJSON() },
        });
      };

      peer.ontrack = (event) => {
        const [stream] = event.streams;
        if (stream) {
          setRemoteStream(stream);
        }
      };

      peer.onconnectionstatechange = () => {
        switch (peer.connectionState) {
          case 'connected':
            if (disconnectTimerRef.current !== null) window.clearTimeout(disconnectTimerRef.current);
            disconnectTimerRef.current = null;
            setStatus('active');
            break;
          case 'failed':
            fail('The call connection failed. A TURN server may be required on this network.');
            break;
          case 'disconnected':
            setStatus('connecting');
            if (disconnectTimerRef.current === null) {
              disconnectTimerRef.current = window.setTimeout(() => {
                if (peerRef.current === peer && peer.connectionState === 'disconnected') {
                  fail('The call disconnected. Please try again.');
                }
              }, 15000);
            }
            break;
      case 'closed':
            // `disconnected` can recover on its own, so only a hard close ends
            // the call here.
            if (peer.connectionState === 'closed') {
              teardown('ended');
            }
            break;
          default:
            break;
        }
      };

      peerRef.current = peer;
      return peer;
    },
    [fail, send, teardown],
  );

  const drainPendingCandidates = useCallback(async (peer: RTCPeerConnection) => {
    const queued = pendingCandidatesRef.current;
    pendingCandidatesRef.current = [];

    for (const candidate of queued) {
      try {
        await peer.addIceCandidate(candidate);
      } catch {
        // An obsolete candidate can arrive after negotiation changes.
      }
    }
  }, []);

  /** Place a call. Returns the generated call id, or null when setup failed. */
  const startCall = useCallback(
    async (media: CallMediaKind, route: CallRoute) => {
      if (peerRef.current || callIdRef.current || incomingCallRef.current) {
        return null;
      }

      const callId = crypto.randomUUID();
      const generation = ++generationRef.current;
      callIdRef.current = callId;
      routeRef.current = route;
      setCallRoute(route);
      mediaKindRef.current = media;
      setMediaKind(media);
      setStatus('dialing');

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(mediaConstraints(media));
      } catch (error) {
        if (generation === generationRef.current) fail(describeMediaError(error));
        return null;
      }

      if (generation !== generationRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return null;
      }

      localStreamRef.current = stream;
      setLocalStream(stream);

      try {
        const peer = createPeerConnection(callId, media, stream);
        const offer = await peer.createOffer();
        if (generation !== generationRef.current) return null;
        await peer.setLocalDescription(offer);
        if (generation !== generationRef.current) return null;

        const delivered = send({
          type: 'webrtc_offer',
          call_id: callId,
          media,
          payload: { sdp: peer.localDescription?.sdp, type: peer.localDescription?.type },
        });

        if (!delivered) {
          fail('The secure socket is not connected, so the call could not be placed.');
          return null;
        }

        return callId;
      } catch {
        if (generation === generationRef.current) fail('Unable to start the call.');
        return null;
      }
    },
    [createPeerConnection, fail, send],
  );

  /** Accept the pending inbound call. */
  const acceptCall = useCallback(async () => {
    const pending = incomingCallRef.current;
    if (!pending || peerRef.current || callIdRef.current) {
      return;
    }

    callIdRef.current = pending.callId;
    const generation = ++generationRef.current;
    mediaKindRef.current = pending.media;
    setMediaKind(pending.media);
    setStatus('connecting');

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(mediaConstraints(pending.media));
    } catch (error) {
      if (generation !== generationRef.current) return;
      send({
        type: 'webrtc_reject',
        call_id: pending.callId,
        media: pending.media,
        payload: {},
      });
      fail(describeMediaError(error));
      return;
    }

    if (generation !== generationRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    localStreamRef.current = stream;
    setLocalStream(stream);
    setIncomingCall(null);
    incomingCallRef.current = null;

    try {
      const peer = createPeerConnection(pending.callId, pending.media, stream);
      await peer.setRemoteDescription(pending.offer);
      if (generation !== generationRef.current) return;
      await drainPendingCandidates(peer);
      if (generation !== generationRef.current) return;

      const answer = await peer.createAnswer();
      if (generation !== generationRef.current) return;
      await peer.setLocalDescription(answer);
      if (generation !== generationRef.current) return;

      if (!send({
        type: 'webrtc_answer',
        call_id: pending.callId,
        media: pending.media,
        payload: { sdp: peer.localDescription?.sdp, type: peer.localDescription?.type },
      })) fail('The socket disconnected before the call could connect.');
    } catch {
      if (generation === generationRef.current) fail('Unable to answer the call.');
    }
  }, [createPeerConnection, drainPendingCandidates, fail, send]);

  /** Decline the pending inbound call. */
  const rejectCall = useCallback(() => {
    const pending = incomingCall;
    if (!pending) {
      return;
    }

    send({
      type: 'webrtc_reject',
      call_id: pending.callId,
      media: pending.media,
      payload: {},
    });

    teardown('idle');
  }, [incomingCall, send, teardown]);

  /** End an in-progress call and tell the peer. */
  const hangUp = useCallback(() => {
    const callId = callIdRef.current;

    if (callId) {
      send({
        type: 'webrtc_hangup',
        call_id: callId,
        media: mediaKindRef.current,
        payload: {},
      });
    }

    teardown('idle');
  }, [send, teardown]);

  // A peer who refreshes or loses the network before connecting sends nothing, so
  // neither side may wait forever. A ringing callee dismisses quietly: a reject from
  // one idle tab would end a call being answered in another.
  useEffect(() => {
    if (status !== 'dialing' && status !== 'ringing' && status !== 'connecting') return;
    const timer = window.setTimeout(() => {
      if (status === 'ringing') teardown('idle');
      else fail(status === 'dialing' ? 'No answer.' : 'The call could not be connected.');
    }, RING_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [status, fail, teardown]);

  const toggleMute = useCallback(() => {
    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    if (!tracks.length) {
      return;
    }

    const nextMuted = tracks[0].enabled;
    tracks.forEach((track) => {
      track.enabled = !nextMuted;
    });
    setIsMuted(nextMuted);
  }, []);

  const toggleCamera = useCallback(() => {
    const tracks = localStreamRef.current?.getVideoTracks() ?? [];
    if (!tracks.length) {
      return;
    }

    const nextOff = tracks[0].enabled;
    tracks.forEach((track) => {
      track.enabled = !nextOff;
    });
    setIsCameraOff(nextOff);
  }, []);

  /**
   * Feed an inbound signal from the chat socket into the call state machine.
   */
  const handleSignal = useCallback(
    async (signal: {
      type: WebRtcSignalType;
      chat_id: string;
      call_id: string;
      sender_id: string;
      media: CallMediaKind;
      payload: Record<string, unknown>;
    }) => {
      const peer = peerRef.current;
      const from: CallRoute = { chatId: signal.chat_id, peerId: signal.sender_id };

      // Everything after the offer must come from the person and chat of this call.
      const route = routeRef.current;
      if (
        signal.type !== 'webrtc_offer' &&
        (route?.chatId !== from.chatId || route.peerId !== from.peerId)
      ) {
        return;
      }

      switch (signal.type) {
        case 'webrtc_offer': {
          // Already busy: turn down the new caller rather than clobbering the
          // live call.
          if (signal.call_id === callIdRef.current || signal.call_id === incomingCallRef.current?.callId) return;
          if (peer || callIdRef.current || incomingCallRef.current) {
            send(
              { type: 'webrtc_reject', call_id: signal.call_id, media: signal.media, payload: { reason: 'busy' } },
              from,
            );
            return;
          }

          pendingCandidatesRef.current = [];
          pendingCallIdRef.current = signal.call_id;
          const incoming: IncomingCall = {
            callId: signal.call_id,
            media: signal.media,
            offer: {
              type: 'offer',
              sdp: String(signal.payload.sdp ?? ''),
            },
            fromUserId: signal.sender_id,
          };
          incomingCallRef.current = incoming;
          routeRef.current = from;
          setCallRoute(from);
          mediaKindRef.current = signal.media;
          setMediaKind(signal.media);
          setIncomingCall(incoming);
          setStatus('ringing');
          return;
        }

        case 'webrtc_answer': {
          // A second answer (another tab of the callee) must not break the first.
          if (!peer || peer.remoteDescription || signal.call_id !== callIdRef.current) {
            return;
          }

          // Set before awaiting, so it cannot overwrite a later 'active'.
          setStatus('connecting');
          try {
            await peer.setRemoteDescription({
              type: 'answer',
              sdp: String(signal.payload.sdp ?? ''),
            });
            await drainPendingCandidates(peer);
          } catch {
            fail('The call answer could not be applied.');
          }
          return;
        }

        case 'webrtc_ice': {
          if (signal.call_id !== callIdRef.current && signal.call_id !== incomingCallRef.current?.callId) return;
          const candidate = signal.payload.candidate as RTCIceCandidateInit | undefined;
          if (!candidate) {
            return;
          }

          // Queue until there is a peer with a remote description to attach to.
          if (!peer || !peer.remoteDescription) {
            if (pendingCallIdRef.current !== signal.call_id) {
              pendingCandidatesRef.current = [];
              pendingCallIdRef.current = signal.call_id;
            }
            if (pendingCandidatesRef.current.length < 256) pendingCandidatesRef.current.push(candidate);
            return;
          }

          try {
            await peer.addIceCandidate(candidate);
          } catch {
            // Ignore candidates the browser can no longer apply.
          }
          return;
        }

        case 'webrtc_reject': {
          if (signal.call_id !== callIdRef.current && signal.call_id !== incomingCallRef.current?.callId) {
            return;
          }
          // Once answered, a late reject from another tab is stale.
          if (peer?.remoteDescription && incomingCallRef.current === null) return;
          onErrorRef.current?.('The call was declined.');
          teardown('idle');
          return;
        }

        case 'webrtc_hangup': {
          if (
            signal.call_id !== callIdRef.current &&
            signal.call_id !== incomingCallRef.current?.callId
          ) {
            return;
          }
          teardown('ended');
          return;
        }

        default:
          return;
      }
    },
    [drainPendingCandidates, fail, send, teardown],
  );

  // Release camera and microphone if the component unmounts mid-call. Depends
  // only on stable refs, so it runs exactly once on unmount.
  useEffect(
    () => () => {
      peerRef.current?.close();
      generationRef.current += 1;
      if (disconnectTimerRef.current !== null) window.clearTimeout(disconnectTimerRef.current);
      peerRef.current = null;
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    },
    [],
  );

  return {
    status,
    mediaKind,
    localStream,
    remoteStream,
    incomingCall,
    callRoute,
    isMuted,
    isCameraOff,
    isCallActive: status !== 'idle' && status !== 'ended' && status !== 'error',
    startCall,
    acceptCall,
    rejectCall,
    hangUp,
    toggleMute,
    toggleCamera,
    handleSignal,
  };
};
