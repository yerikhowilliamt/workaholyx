import { describe, expect, it } from '@jest/globals';

import { FixedWindowRateLimiter, type RateLimitClock } from './rate-limiter.js';

class FakeClock implements RateLimitClock {
  constructor(public now = 1_000) {}
  nowMs(): number {
    return this.now;
  }
}

const RULE = { limit: 3, windowMs: 60_000 };

function limiter(clock: FakeClock, maxBuckets = 100, sweepIntervalMs = 10_000) {
  return new FixedWindowRateLimiter({ maxBuckets, sweepIntervalMs }, clock);
}

describe('FixedWindowRateLimiter (B1.10)', () => {
  it('allows the request at the limit and refuses the next one with the time left', () => {
    const clock = new FakeClock();
    const counters = limiter(clock);
    for (let i = 0; i < RULE.limit; i++) expect(counters.hit('k', RULE)).toEqual({ allowed: true });
    clock.now += 15_000;
    expect(counters.hit('k', RULE)).toEqual({ allowed: false, retryAfterMs: 45_000 });
  });

  it('opens a new window exactly when the old one ends, and not before', () => {
    const clock = new FakeClock();
    const counters = limiter(clock);
    for (let i = 0; i < RULE.limit; i++) counters.hit('k', RULE);
    clock.now += RULE.windowMs - 1;
    expect(counters.hit('k', RULE)).toEqual({ allowed: false, retryAfterMs: 1 });
    clock.now += 1;
    expect(counters.hit('k', RULE)).toEqual({ allowed: true });
    expect(counters.hit('k', RULE)).toEqual({ allowed: true });
    expect(counters.hit('k', RULE)).toEqual({ allowed: true });
    expect(counters.hit('k', RULE).allowed).toBe(false);
  });

  it('does not extend the window or count refused requests', () => {
    const clock = new FakeClock();
    const counters = limiter(clock);
    for (let i = 0; i < 10; i++) counters.hit('k', RULE);
    clock.now += RULE.windowMs;
    expect(counters.hit('k', RULE)).toEqual({ allowed: true });
  });

  it('counts each key on its own', () => {
    const clock = new FakeClock();
    const counters = limiter(clock);
    for (let i = 0; i < RULE.limit; i++) counters.hit('route-a|ip:1', RULE);
    expect(counters.hit('route-a|ip:1', RULE).allowed).toBe(false);
    expect(counters.hit('route-b|ip:1', RULE).allowed).toBe(true);
    expect(counters.hit('route-a|ip:2', RULE).allowed).toBe(true);
  });

  it('sweeps expired buckets once per sweep interval', () => {
    const clock = new FakeClock();
    const counters = limiter(clock, 100, 10_000);
    for (let i = 0; i < 50; i++) counters.hit(`k${String(i)}`, { limit: 1, windowMs: 5_000 });
    counters.hit('long', RULE);
    expect(counters.size).toBe(51);
    clock.now += 9_999;
    counters.hit('long', RULE);
    expect(counters.size).toBe(51); // expired, but the sweep is not due yet
    clock.now += 1;
    counters.hit('long', RULE);
    expect(counters.size).toBe(1);
  });

  it('never holds more than maxBuckets: expired buckets go first, then the oldest one still admitting', () => {
    const clock = new FakeClock();
    const counters = limiter(clock, 3, 1_000_000);
    counters.hit('short', { limit: 1, windowMs: 10 });
    counters.hit('a', RULE);
    counters.hit('b', RULE);
    clock.now += 10; // "short" has expired, but no periodic sweep is due
    counters.hit('c', RULE);
    expect(counters.size).toBe(3);
    // "a" and "b" survived: the expired bucket made the room.
    for (let i = 0; i < 2; i++) counters.hit('a', RULE);
    expect(counters.hit('a', RULE).allowed).toBe(false);

    // Full of live buckets: "a" is refusing, so the oldest one still admitting ("b") goes.
    counters.hit('d', RULE);
    expect(counters.size).toBe(3);
    expect(counters.hit('a', RULE).allowed).toBe(false);
    expect(counters.size).toBe(3);
  });

  it('keeps a refusing bucket when the table fills: filling it does not reset a limit (B1.10 Scope)', () => {
    const clock = new FakeClock();
    const counters = limiter(clock, 2, 1_000_000);
    const rule = { limit: 1, windowMs: 60_000 };
    expect(counters.hit('attacker', rule).allowed).toBe(true);
    expect(counters.hit('attacker', rule).allowed).toBe(false);
    // Each other key stays below its limit, so it is the one evicted.
    for (let i = 0; i < 50; i++) counters.hit(`other-${String(i)}`, RULE);
    expect(counters.size).toBe(2);
    expect(counters.hit('attacker', rule)).toEqual({ allowed: false, retryAfterMs: 60_000 });
  });

  it('evicts the refusing bucket whose window ends soonest when every live bucket is refusing', () => {
    const clock = new FakeClock();
    const counters = limiter(clock, 2, 1_000_000);
    const long = { limit: 1, windowMs: 60_000 };
    const short = { limit: 1, windowMs: 20_000 };
    counters.hit('long', long);
    counters.hit('short', short);
    counters.hit('long', long);
    counters.hit('short', short);
    counters.hit('new', long); // both refusing: "short" ends first and goes
    expect(counters.size).toBe(2);
    expect(counters.hit('long', long).allowed).toBe(false);
    expect(counters.hit('short', short).allowed).toBe(true);
  });
});
