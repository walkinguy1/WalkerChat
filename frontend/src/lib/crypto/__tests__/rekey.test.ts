import { describe, expect, it } from 'vitest';

import {
  ENTRY_TTL_MS,
  MAX_REQUESTS,
  MAX_TRACKED,
  RETRY_GAPS_MS,
  RekeyTracker,
  ResponseThrottle,
} from '../rekey';

const KEY = { groupId: 'g', senderId: 'alice', epoch: 2 };

const clock = () => {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

describe('RekeyTracker', () => {
  it('asks straight away, then not again while it waits', () => {
    const time = clock();
    const tracker = new RekeyTracker(time.now);

    expect(tracker.noteMissing(KEY)).toBe('request');
    expect(tracker.status(KEY)).toBe('pending');
    // Many messages from the same sender fail at once: still one request.
    for (let i = 0; i < 20; i += 1) {
      expect(tracker.noteMissing(KEY)).toBe('wait');
    }
  });

  it('retries after each gap, then gives up rather than waiting forever', () => {
    const time = clock();
    const tracker = new RekeyTracker(time.now);
    const decisions = [tracker.noteMissing(KEY)];

    for (const gap of RETRY_GAPS_MS) {
      time.advance(gap - 1);
      decisions.push(tracker.noteMissing(KEY));
      time.advance(1);
      decisions.push(tracker.noteMissing(KEY));
    }

    expect(decisions).toEqual(['request', 'wait', 'request', 'wait', 'request', 'wait', 'request']);
    expect(decisions.filter((decision) => decision === 'request')).toHaveLength(MAX_REQUESTS);

    expect(tracker.noteMissing(KEY)).toBe('stalled');
    expect(tracker.status(KEY)).toBe('stalled');
    time.advance(60_000);
    expect(tracker.noteMissing(KEY)).toBe('stalled');
  });

  it('is not permanent: the entry expires and a later message may ask again', () => {
    const time = clock();
    const tracker = new RekeyTracker(time.now);
    tracker.noteMissing(KEY);
    for (const gap of RETRY_GAPS_MS) {
      time.advance(gap);
      tracker.noteMissing(KEY);
    }
    expect(tracker.status(KEY)).toBe('stalled');

    time.advance(ENTRY_TTL_MS);

    expect(tracker.status(KEY)).toBe('none');
    expect(tracker.noteMissing(KEY)).toBe('request');
  });

  it('forgets a request once the key arrives', () => {
    const tracker = new RekeyTracker(clock().now);
    tracker.noteMissing(KEY);

    tracker.resolve(KEY);

    expect(tracker.status(KEY)).toBe('none');
    expect(tracker.noteMissing(KEY)).toBe('request');
  });

  it('tracks each sender and epoch independently', () => {
    const tracker = new RekeyTracker(clock().now);

    expect(tracker.noteMissing(KEY)).toBe('request');
    expect(tracker.noteMissing({ ...KEY, senderId: 'bob' })).toBe('request');
    expect(tracker.noteMissing({ ...KEY, epoch: 3 })).toBe('request');
    expect(tracker.noteMissing({ ...KEY, groupId: 'h' })).toBe('request');
  });

  it('clears one group without touching another', () => {
    const tracker = new RekeyTracker(clock().now);
    tracker.noteMissing(KEY);
    tracker.noteMissing({ ...KEY, groupId: 'h' });

    tracker.clearGroup('g');

    expect(tracker.status(KEY)).toBe('none');
    expect(tracker.status({ ...KEY, groupId: 'h' })).toBe('pending');
  });

  it('is bounded, so a flood of distinct senders cannot grow it without limit', () => {
    const tracker = new RekeyTracker(clock().now);

    for (let i = 0; i < MAX_TRACKED * 3; i += 1) {
      tracker.noteMissing({ groupId: 'g', senderId: `member-${i}`, epoch: 1 });
    }

    expect(tracker.size).toBe(MAX_TRACKED);
  });
});

describe('ResponseThrottle', () => {
  it('answers a requester once per gap, per group and epoch', () => {
    const time = clock();
    const throttle = new ResponseThrottle(time.now, 10_000);

    expect(throttle.allow('bob', 'g', 1)).toBe(true);
    expect(throttle.allow('bob', 'g', 1)).toBe(false);
    expect(throttle.allow('bob', 'g', 2)).toBe(true);
    expect(throttle.allow('carol', 'g', 1)).toBe(true);

    time.advance(10_000);
    expect(throttle.allow('bob', 'g', 1)).toBe(true);
  });

  it('is bounded too', () => {
    const throttle = new ResponseThrottle(clock().now, 10_000, 8);

    for (let i = 0; i < 100; i += 1) {
      throttle.allow(`member-${i}`, 'g', 1);
    }

    // The oldest were evicted, so they may be answered again; the table did not grow.
    expect(throttle.allow('member-0', 'g', 1)).toBe(true);
  });
});
