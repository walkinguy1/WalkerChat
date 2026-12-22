// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWebRTC } from '../useWebRTC';

const track = () => ({ enabled: true, stop: vi.fn() });
const makeStream = () => {
  const audio = track();
  return { audio, getTracks: () => [audio], getAudioTracks: () => [audio], getVideoTracks: () => [] };
};

class FakePeer {
  static instances: FakePeer[] = [];
  connectionState = 'new';
  remoteDescription: unknown = null;
  localDescription: unknown = null;
  onicecandidate = null;
  ontrack = null;
  onconnectionstatechange: (() => void) | null = null;
  addTrack = vi.fn();
  addIceCandidate = vi.fn(async () => undefined);
  createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'offer' }));
  createAnswer = vi.fn(async () => ({ type: 'answer', sdp: 'answer' }));
  setLocalDescription = vi.fn(async (value: unknown) => { this.localDescription = value; });
  setRemoteDescription = vi.fn(async (value: unknown) => { this.remoteDescription = value; });
  close = vi.fn();
  constructor() { FakePeer.instances.push(this); }
}

const route = { chatId: 'chat', peerId: 'peer' };
const offer = {
  type: 'webrtc_offer' as const, call_id: 'current', chat_id: 'chat', sender_id: 'peer',
  media: 'audio' as const, payload: { sdp: 'offer' },
};

describe('one-to-one calls', () => {
  const sendSignal = vi.fn(() => true);
  const getUserMedia = vi.fn();
  beforeEach(() => {
    FakePeer.instances = [];
    vi.clearAllMocks();
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia } });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('requests microphone only and stops tracks on hangup', async () => {
    const stream = makeStream();
    getUserMedia.mockResolvedValue(stream);
    const { result } = renderHook(() => useWebRTC({ sendSignal, iceServers: [], socketOpen: true }));
    await act(async () => { await result.current.startCall('audio', route); });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    act(() => result.current.toggleMute());
    expect(stream.audio.enabled).toBe(false);
    act(() => result.current.hangUp());
    expect(stream.audio.stop).toHaveBeenCalled();
    expect(FakePeer.instances[0].close).toHaveBeenCalled();
    expect(result.current.status).toBe('idle');
  });

  it('stops media acquired after a call was cancelled', async () => {
    const stream = makeStream();
    let resolve!: (value: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((done) => { resolve = done; }));
    const { result } = renderHook(() => useWebRTC({ sendSignal, iceServers: [], socketOpen: true }));
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.startCall('audio', route); });
    act(() => result.current.hangUp());
    await act(async () => { resolve(stream); await pending; });
    expect(stream.audio.stop).toHaveBeenCalled();
    expect(FakePeer.instances).toHaveLength(0);
  });

  it('queues candidates for the ringing call and ignores stale calls', async () => {
    getUserMedia.mockResolvedValue(makeStream());
    const { result } = renderHook(() => useWebRTC({ sendSignal, iceServers: [], socketOpen: true }));
    const signal = { type: 'webrtc_offer' as const, call_id: 'current', chat_id: 'chat', sender_id: 'peer', media: 'audio' as const, payload: { sdp: 'offer' } };
    await act(async () => {
      await result.current.handleSignal(signal);
      await result.current.handleSignal(signal);
      await result.current.handleSignal({ ...signal, type: 'webrtc_ice', call_id: 'old', payload: { candidate: { candidate: 'old' } } });
      await result.current.handleSignal({ ...signal, type: 'webrtc_ice', payload: { candidate: { candidate: 'current' } } });
    });
    expect(sendSignal).not.toHaveBeenCalled();
    await act(async () => { await result.current.acceptCall(); });
    expect(FakePeer.instances[0].addIceCandidate).toHaveBeenCalledTimes(1);
    expect(FakePeer.instances[0].addIceCandidate).toHaveBeenCalledWith({ candidate: 'current' });
  });

  it('reports permission denial and releases the call on socket closure', async () => {
    const onError = vi.fn();
    getUserMedia.mockRejectedValueOnce(new DOMException('private detail', 'NotAllowedError'));
    const { result, rerender } = renderHook(({ open }) => useWebRTC({ sendSignal, iceServers: [], socketOpen: open, onError }), { initialProps: { open: true } });
    await act(async () => { await result.current.startCall('audio', route); });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('denied'));
    const stream = makeStream();
    getUserMedia.mockResolvedValue(stream);
    await act(async () => { await result.current.startCall('audio', route); });
    rerender({ open: false });
    expect(stream.audio.stop).toHaveBeenCalled();
    expect(result.current.status).toBe('error');
  });

  it('ends a persistently disconnected call and permits a new one', async () => {
    vi.useFakeTimers();
    getUserMedia.mockResolvedValue(makeStream());
    const { result } = renderHook(() => useWebRTC({ sendSignal, iceServers: [], socketOpen: true }));
    await act(async () => { await result.current.startCall('audio', route); });
    const peer = FakePeer.instances[0];
    act(() => { peer.connectionState = 'disconnected'; peer.onconnectionstatechange?.(); });
    act(() => { vi.advanceTimersByTime(15000); });
    expect(peer.close).toHaveBeenCalled();
    expect(result.current.status).toBe('error');
  });

  const render = () => renderHook(() => useWebRTC({ sendSignal, iceServers: [], socketOpen: true }));
  const addressed = { chat_id: 'chat', target_id: 'peer' };

  it('answers the caller and rejects a second caller in their own chat', async () => {
    getUserMedia.mockResolvedValue(makeStream());
    const { result } = render();
    await act(async () => { await result.current.handleSignal(offer); });
    await act(async () => {
      await result.current.handleSignal({ ...offer, call_id: 'other', chat_id: 'chat-2', sender_id: 'mallory' });
    });
    expect(sendSignal).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'webrtc_reject', chat_id: 'chat-2', target_id: 'mallory',
    }));
    await act(async () => { await result.current.acceptCall(); });
    expect(sendSignal).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'webrtc_answer', ...addressed }));
  });

  it('ignores a hang-up or reject that is not from this call peer', async () => {
    const { result } = render();
    await act(async () => { await result.current.handleSignal(offer); });
    await act(async () => {
      await result.current.handleSignal({ ...offer, type: 'webrtc_hangup', sender_id: 'mallory' });
      await result.current.handleSignal({ ...offer, type: 'webrtc_reject', chat_id: 'chat-2' });
    });
    expect(result.current.status).toBe('ringing');
  });

  it('keeps an answered call despite a duplicate answer or late reject', async () => {
    getUserMedia.mockResolvedValue(makeStream());
    const { result } = render();
    let callId = '';
    await act(async () => { callId = (await result.current.startCall('audio', route))!; });
    const answer = { ...offer, type: 'webrtc_answer' as const, call_id: callId };
    await act(async () => { await result.current.handleSignal(answer); });
    await act(async () => {
      await result.current.handleSignal(answer);
      await result.current.handleSignal({ ...answer, type: 'webrtc_reject' });
    });
    expect(FakePeer.instances[0].setRemoteDescription).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('connecting');
  });

  it('tells the peer when the connection fails', async () => {
    getUserMedia.mockResolvedValue(makeStream());
    const { result } = render();
    await act(async () => { await result.current.startCall('audio', route); });
    const peer = FakePeer.instances[0];
    act(() => { peer.connectionState = 'failed'; peer.onconnectionstatechange?.(); });
    expect(sendSignal).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'webrtc_hangup', ...addressed }));
  });

  it('gives up on an unanswered call', async () => {
    vi.useFakeTimers();
    const stream = makeStream();
    getUserMedia.mockResolvedValue(stream);
    const { result } = render();
    await act(async () => { await result.current.startCall('audio', route); });
    act(() => { vi.advanceTimersByTime(45_000); });
    expect(result.current.status).toBe('error');
    expect(stream.audio.stop).toHaveBeenCalled();
    expect(sendSignal).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'webrtc_hangup' }));
  });

  it('dismisses an unanswered incoming call without sending anything', async () => {
    vi.useFakeTimers();
    const { result } = render();
    await act(async () => { await result.current.handleSignal(offer); });
    act(() => { vi.advanceTimersByTime(45_000); });
    expect(result.current.status).toBe('idle');
    expect(sendSignal).not.toHaveBeenCalled();
  });
});
