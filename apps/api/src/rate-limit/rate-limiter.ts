// In-memory fixed-window request counters (B1.10, System Design §7.1).
//
// Limitation, accepted for the single API process (§7.1): the counters live in
// this process's memory, so they reset when the process restarts and are not
// shared between processes. The two-process profile (B3) must handle or
// document that; a shared store (Redis) is out of scope here.
//
// Each key (route and subject) has one bucket: the start of its current window
// and the requests counted in it. A request inside the window is counted until
// the limit; past the limit it is refused with the time left in the window. A
// request after the window opens a new one. Memory is bounded: expired buckets
// are swept at most once per sweep interval and whenever the table is full.
// If it is still full, the oldest bucket that has not reached its limit is
// evicted (Map order is insertion order, and a bucket is re-inserted when its
// window restarts): a bucket that is refusing keeps refusing until its window
// ends, so filling the table cannot reset a client's limit (B1.10 Scope:
// "evicting expired buckets"; decided 2026-10-04 after a blind-spot audit).
// Only when every live bucket is refusing is one of them evicted, the one
// whose window ends soonest, so the least protection is lost.
import type { RateLimitRule } from '../config/tuning-values.js';

/** A monotonic millisecond clock; tests inject a fake one. */
export interface RateLimitClock {
  nowMs(): number;
}

export const SYSTEM_RATE_LIMIT_CLOCK: RateLimitClock = { nowMs: () => performance.now() };

export type RateLimitDecision =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number };

interface Bucket {
  readonly windowStart: number;
  readonly windowEnd: number;
  /** The rule's limit, so eviction can tell a refusing bucket from one that still admits. */
  readonly limit: number;
  count: number;
}

export interface RateLimiterOptions {
  readonly maxBuckets: number;
  readonly sweepIntervalMs: number;
}

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private nextSweepAt: number;

  constructor(
    private readonly options: RateLimiterOptions,
    private readonly clock: RateLimitClock,
  ) {
    if (options.maxBuckets < 1) throw new RangeError('maxBuckets must be at least 1');
    this.nextSweepAt = clock.nowMs() + options.sweepIntervalMs;
  }

  /** Counts one request for `key` under `rule`, or refuses it. */
  hit(key: string, rule: RateLimitRule): RateLimitDecision {
    const now = this.clock.nowMs();
    if (now >= this.nextSweepAt) this.sweep(now);

    const bucket = this.buckets.get(key);
    if (bucket !== undefined && now < bucket.windowEnd) {
      if (bucket.count >= rule.limit) {
        return { allowed: false, retryAfterMs: bucket.windowEnd - now };
      }
      bucket.count++;
      return { allowed: true };
    }

    this.buckets.delete(key);
    this.makeRoom(now);
    this.buckets.set(key, {
      windowStart: now,
      windowEnd: now + rule.windowMs,
      limit: rule.limit,
      count: 1,
    });
    return { allowed: true };
  }

  /** Live and expired buckets currently held (for tests and diagnostics). */
  get size(): number {
    return this.buckets.size;
  }

  private makeRoom(now: number): void {
    if (this.buckets.size < this.options.maxBuckets) return;
    this.sweep(now);
    while (this.buckets.size >= this.options.maxBuckets) this.evictOne();
  }

  /** Evicts the oldest bucket below its limit, else the refusing bucket whose window ends soonest. */
  private evictOne(): void {
    let soonest: string | undefined;
    let soonestEnd = Infinity;
    for (const [key, bucket] of this.buckets) {
      if (bucket.count < bucket.limit) {
        this.buckets.delete(key);
        return;
      }
      if (bucket.windowEnd < soonestEnd) {
        soonest = key;
        soonestEnd = bucket.windowEnd;
      }
    }
    if (soonest !== undefined) this.buckets.delete(soonest);
  }

  private sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.windowEnd <= now) this.buckets.delete(key);
    }
    this.nextSweepAt = now + this.options.sweepIntervalMs;
  }
}
