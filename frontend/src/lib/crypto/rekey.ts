/**
 * Bookkeeping for a missing group sender key.
 *
 * A member can be offline while a group's keys rotate, and distributions are relayed,
 * not stored, so they miss it. The recovery is to ask the sender again. This module is
 * the policy for that, kept apart from the network and the UI so it can be tested with a
 * fake clock:
 *
 * - at most one request per (group, sender, epoch) at a time, however many messages
 *   from that sender fail meanwhile;
 * - a short, growing delay between retries, and a hard cap on attempts, after which the
 *   state is `stalled` and the UI says so instead of waiting forever;
 * - entries expire, so a stalled state is not permanent: a later message tries again;
 * - the table itself is bounded, so a hostile or merely busy group cannot grow it
 *   without limit.
 *
 * Nothing here is secret, and nothing here can make a message readable: it only decides
 * when to ask.
 */

export type RekeyKey = {
  groupId: string;
  senderId: string;
  epoch: number;
};

export type RekeyDecision = 'request' | 'wait' | 'stalled';
export type RekeyStatus = 'none' | 'pending' | 'stalled';

/** Gap before the 2nd, 3rd and 4th request. The 1st goes out immediately. */
export const RETRY_GAPS_MS = [5_000, 15_000, 45_000] as const;
export const MAX_REQUESTS = RETRY_GAPS_MS.length + 1;
/** After this long without an answer the entry is forgotten and the cycle may restart. */
export const ENTRY_TTL_MS = 10 * 60_000;
export const MAX_TRACKED = 256;

type Entry = { firstAt: number; lastRequestAt: number; requests: number };

const keyOf = ({ groupId, senderId, epoch }: RekeyKey): string =>
  `${groupId}|${senderId}|${epoch}`;

export class RekeyTracker {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** A message from this sender in this epoch could not be read for want of a key. */
  noteMissing(key: RekeyKey): RekeyDecision {
    this.prune();
    const id = keyOf(key);
    const at = this.now();
    const entry = this.entries.get(id);

    if (!entry) {
      this.entries.delete(id);
      this.entries.set(id, { firstAt: at, lastRequestAt: at, requests: 1 });
      this.evictOverflow();
      return 'request';
    }

    if (entry.requests >= MAX_REQUESTS) {
      return 'stalled';
    }

    if (at - entry.lastRequestAt >= RETRY_GAPS_MS[entry.requests - 1]) {
      entry.requests += 1;
      entry.lastRequestAt = at;
      return 'request';
    }

    return 'wait';
  }

  status(key: RekeyKey): RekeyStatus {
    this.prune();
    const entry = this.entries.get(keyOf(key));
    if (!entry) return 'none';
    return entry.requests >= MAX_REQUESTS ? 'stalled' : 'pending';
  }

  /** The key arrived. */
  resolve(key: RekeyKey): void {
    this.entries.delete(keyOf(key));
  }

  /** We left the group, or it is gone. */
  clearGroup(groupId: string): void {
    for (const id of [...this.entries.keys()]) {
      if (id.startsWith(`${groupId}|`)) this.entries.delete(id);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(): void {
    const cutoff = this.now() - ENTRY_TTL_MS;
    for (const [id, entry] of this.entries) {
      if (entry.firstAt <= cutoff) this.entries.delete(id);
    }
  }

  private evictOverflow(): void {
    while (this.entries.size > MAX_TRACKED) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }
}

/**
 * Answers to key requests are rate limited too: a member can only make us re-encrypt a
 * key so often, which bounds the work a misbehaving peer (or the relay) can cause.
 */
export class ResponseThrottle {
  private readonly last = new Map<string, number>();
  private readonly now: () => number;
  private readonly minGapMs: number;
  private readonly maxTracked: number;

  constructor(now: () => number = Date.now, minGapMs = 10_000, maxTracked = 256) {
    this.now = now;
    this.minGapMs = minGapMs;
    this.maxTracked = maxTracked;
  }

  allow(requesterId: string, groupId: string, epoch: number): boolean {
    const id = `${requesterId}|${groupId}|${epoch}`;
    const at = this.now();
    const previous = this.last.get(id);
    if (previous !== undefined && at - previous < this.minGapMs) {
      return false;
    }

    this.last.delete(id);
    this.last.set(id, at);
    while (this.last.size > this.maxTracked) {
      const oldest = this.last.keys().next().value;
      if (oldest === undefined) break;
      this.last.delete(oldest);
    }
    return true;
  }
}
