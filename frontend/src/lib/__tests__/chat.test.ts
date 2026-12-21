import { describe, expect, it } from 'vitest';

import { acknowledgeMessage, belongsToActiveChat, compareSentAt, decodeMessagePayload, groupEpochOf, mergeMessages, selectEnvelope } from '../chat';
import type { DisplayMessage } from '../../types/chat';

const message = (overrides: Partial<DisplayMessage>): DisplayMessage => ({
  id: 'id',
  clientMessageId: 'client-1',
  serverMessageId: undefined,
  senderId: 'alice',
  body: 'body',
  sentAt: '2026-09-05T10:00:00.000Z',
  state: 'sending',
  ...overrides,
});

describe('compareSentAt', () => {
  it('orders the server format and the client format consistently', () => {
    // The server sends naive UTC; the client uses toISOString(). Comparing these as
    // strings gives the wrong answer, which is what this guards.
    const serverFormat = '2026-09-05T10:00:01';
    const clientFormat = '2026-09-05T10:00:00.000Z';

    expect(compareSentAt(clientFormat, serverFormat)).toBeLessThan(0);
    expect(compareSentAt(serverFormat, clientFormat)).toBeGreaterThan(0);
  });

  it('treats the same instant in both formats as equal', () => {
    expect(compareSentAt('2026-09-05T10:00:00', '2026-09-05T10:00:00.000Z')).toBe(0);
  });

  it('sorts unparseable values last instead of throwing', () => {
    expect(compareSentAt('not a date', '2026-09-05T10:00:00Z')).toBeGreaterThan(0);
    expect(compareSentAt('2026-09-05T10:00:00Z', 'not a date')).toBeLessThan(0);
    expect(compareSentAt('not a date', 'also not a date')).toBe(0);
  });
});

describe('belongsToActiveChat', () => {
  it('rejects delayed results from the conversation that was just left', () => {
    expect(belongsToActiveChat('chat-old', 'chat-new')).toBe(false);
    expect(belongsToActiveChat('chat-new', 'chat-new')).toBe(true);
    expect(belongsToActiveChat('chat-old', null)).toBe(false);
  });
});

describe('encrypted attachment payload compatibility', () => {
  it('continues to read historical unversioned image descriptors', () => {
    const attachment = { kind: 'image', media_id: 'old', key: 'key', iv: 'iv', mime: 'image/png', name: 'old.png', size: 5 } as const;
    expect(decodeMessagePayload(JSON.stringify({ _wc: 1, caption: '', attachment }))).toMatchObject({ kind: 'message', attachment });
  });

  it('reads only version 2 generic document descriptors', () => {
    const file = { kind: 'file', version: 2, media_id: 'new', key: 'key', iv: 'iv', mime: 'application/pdf', name: 'doc.pdf', size: 10 } as const;
    expect(decodeMessagePayload(JSON.stringify({ _wc: 1, caption: '', attachment: file }))).toMatchObject({ kind: 'message', attachment: file });
    const unsupported = decodeMessagePayload(JSON.stringify({ _wc: 1, caption: '', attachment: { ...file, version: 3 } }));
    expect(unsupported).toMatchObject({ kind: 'message', body: JSON.stringify({ _wc: 1, caption: '', attachment: { ...file, version: 3 } }) });
  });
});

describe('mergeMessages', () => {
  it('keeps two pending sends apart', () => {
    // Both have an undefined serverMessageId. Matching on that made the second send
    // replace the first, so one message visibly vanished.
    const first = message({ clientMessageId: 'client-1', body: 'first' });
    const second = message({
      clientMessageId: 'client-2',
      body: 'second',
      sentAt: '2026-09-05T10:00:01.000Z',
    });

    const merged = mergeMessages(mergeMessages([], first), second);

    expect(merged).toHaveLength(2);
    expect(merged.map((entry) => entry.body)).toEqual(['first', 'second']);
  });

  it('replaces the optimistic copy when the server echo arrives', () => {
    const optimistic = message({ clientMessageId: 'client-1', body: 'hello' });
    const acknowledged = message({
      clientMessageId: 'client-1',
      serverMessageId: 'server-1',
      body: 'hello',
      state: 'sent',
    });

    const merged = mergeMessages(mergeMessages([], optimistic), acknowledged);

    expect(merged).toHaveLength(1);
    expect(merged[0].state).toBe('sent');
    expect(merged[0].serverMessageId).toBe('server-1');
  });

  it('deduplicates a repeated server echo', () => {
    const acknowledged = message({
      clientMessageId: 'client-1',
      serverMessageId: 'server-1',
      state: 'sent',
    });

    const merged = mergeMessages(mergeMessages([], acknowledged), acknowledged);
    expect(merged).toHaveLength(1);
  });

  it('matches on server id even when client ids differ', () => {
    // History fetched after a reload has no client id to match on.
    const fromHistory = message({
      clientMessageId: 'server-1',
      serverMessageId: 'server-1',
      state: 'sent',
    });
    const fromSocket = message({
      clientMessageId: 'client-1',
      serverMessageId: 'server-1',
      state: 'sent',
    });

    expect(mergeMessages(mergeMessages([], fromHistory), fromSocket)).toHaveLength(1);
  });

  it('sorts inserted messages by instant, across both timestamp formats', () => {
    const later = message({ clientMessageId: 'b', sentAt: '2026-09-05T10:00:05.000Z' });
    const earlier = message({ clientMessageId: 'a', sentAt: '2026-09-05T10:00:01' });

    const merged = mergeMessages(mergeMessages([], later), earlier);
    expect(merged.map((entry) => entry.clientMessageId)).toEqual(['a', 'b']);
  });
});

describe('acknowledgeMessage', () => {
  it('marks the optimistic copy sent without touching its body', () => {
    // The echo of our own message is never decrypted, so the body has to survive.
    const pending = message({ clientMessageId: 'client-1', body: 'what I said' });
    const acknowledged = acknowledgeMessage(
      [pending],
      'client-1',
      'server-1',
      '2026-09-05T10:00:02',
    );

    expect(acknowledged).toHaveLength(1);
    expect(acknowledged[0].body).toBe('what I said');
    expect(acknowledged[0].state).toBe('sent');
    expect(acknowledged[0].serverMessageId).toBe('server-1');
    expect(acknowledged[0].id).toBe('server-1');
  });

  it('adopts the server timestamp', () => {
    const pending = message({ clientMessageId: 'client-1', sentAt: '2026-09-05T09:59:00.000Z' });
    const acknowledged = acknowledgeMessage([pending], 'client-1', 'server-1', '2026-09-05T10:00:02');

    expect(acknowledged[0].sentAt).toBe('2026-09-05T10:00:02');
  });

  it('ignores an echo with no local copy', () => {
    // Sent from another tab or device: nothing to reconcile, and nothing decryptable.
    const existing = message({ clientMessageId: 'client-1' });
    expect(acknowledgeMessage([existing], 'client-999', 'server-9', '2026-09-05T10:00:02')).toEqual([
      existing,
    ]);
  });

  it('leaves other messages untouched', () => {
    const first = message({ clientMessageId: 'client-1', body: 'first' });
    const second = message({
      clientMessageId: 'client-2',
      body: 'second',
      sentAt: '2026-09-05T10:00:01.000Z',
    });

    const acknowledged = acknowledgeMessage([first, second], 'client-1', 'server-1', '2026-09-05T10:00:00');
    expect(acknowledged.find((entry) => entry.clientMessageId === 'client-2')?.state).toBe('sending');
  });
});

describe('groupEpochOf', () => {
  it('stamps the epoch on rooms', () => {
    expect(groupEpochOf({ kind: 'room', membership_epoch: 4 })).toBe(4);
    expect(groupEpochOf({ kind: 'room', membership_epoch: 0 })).toBe(0);
  });

  it('leaves direct chats without one, which the server would refuse', () => {
    expect(groupEpochOf({ kind: 'direct', membership_epoch: 0 })).toBeUndefined();
  });
});

describe('duplicate and reordered deliveries', () => {
  const readable: DisplayMessage = {
    id: 'srv-1',
    clientMessageId: 'c1',
    serverMessageId: 'srv-1',
    senderId: 'alice',
    body: 'hello',
    sentAt: '2026-12-20T10:00:00Z',
    state: 'sent',
  };
  const failedRead: DisplayMessage = { ...readable, body: '', state: 'failed', failure: 'undecryptable' };

  it('does not let a failed second read replace a message that was already readable', () => {
    // The second decrypt of a consumed message always fails; it must not erase the first.
    const merged = mergeMessages([readable], failedRead);

    expect(merged).toEqual([readable]);
  });

  it('holds when the duplicate matches on the client id alone', () => {
    const noServerId = { ...failedRead, serverMessageId: undefined };

    expect(mergeMessages([{ ...readable, serverMessageId: undefined }], noServerId)[0].body).toBe(
      'hello',
    );
  });

  it('still lets a readable message replace a failed one, so a retry can succeed', () => {
    const merged = mergeMessages([failedRead], readable);

    expect(merged).toEqual([readable]);
  });

  it('keeps one copy however many times the same readable event arrives', () => {
    let state: DisplayMessage[] = [];
    for (let i = 0; i < 4; i += 1) {
      state = mergeMessages(state, readable);
    }

    expect(state).toHaveLength(1);
  });

  it('orders reordered arrivals by send time', () => {
    const later = { ...readable, id: 'srv-2', serverMessageId: 'srv-2', clientMessageId: 'c2', sentAt: '2026-12-20T10:05:00Z', body: 'second' };

    const merged = mergeMessages(mergeMessages([], later), readable);

    expect(merged.map((message) => message.body)).toEqual(['hello', 'second']);
  });
});

describe('selectEnvelope', () => {
  const envelopes = { 'device-1': 'for-device-1', 'device-2': 'for-device-2', '*': 'shared' };

  it('reads a direct message only from the entry for this device', () => {
    expect(selectEnvelope(envelopes, 'device-2', 'direct')).toBe('for-device-2');
  });

  it('does not fall back to the shared entry in a direct chat', () => {
    expect(selectEnvelope({ '*': 'shared' }, 'device-1', 'direct')).toBeNull();
    expect(selectEnvelope(envelopes, 'device-3', 'direct')).toBeNull();
  });

  it('reads a group message only from the shared entry', () => {
    expect(selectEnvelope(envelopes, 'device-1', 'room')).toBe('shared');
    expect(selectEnvelope({ 'device-1': 'per-device' }, 'device-1', 'room')).toBeNull();
  });

  it('treats a missing or empty entry, or an unknown chat, as not addressed to us', () => {
    expect(selectEnvelope({ 'device-1': '' }, 'device-1', 'direct')).toBeNull();
    expect(selectEnvelope(envelopes, null, 'direct')).toBeNull();
    expect(selectEnvelope(envelopes, 'device-1', null)).toBeNull();
  });

  it('cannot be tricked into reading the shared entry by naming this device "*"', () => {
    expect(selectEnvelope(envelopes, '*', 'direct')).toBeNull();
  });

  it('does not read inherited object properties as envelopes', () => {
    expect(selectEnvelope({}, 'constructor', 'direct')).toBeNull();
    expect(selectEnvelope({}, '__proto__', 'direct')).toBeNull();
  });
});
