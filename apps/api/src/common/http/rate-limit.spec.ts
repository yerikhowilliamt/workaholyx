import { Reflector } from '@nestjs/core';
import {
  declareRateLimit,
  INVALID_IP_KEY,
  ipKey,
  MAX_RATE_LIMIT_KEY_LENGTH,
  RATE_LIMIT_SWEEP_INTERVAL_MS,
  RateLimit,
  RateLimitedException,
  RateLimiter,
} from './rate-limit';

/** A limiter on a clock the test moves; returns the limiter and the clock setter. */
function limiterAt(start = 1_000, maxEntries?: number) {
  let now = start;
  const limiter = new RateLimiter(() => now, maxEntries);
  return {
    limiter,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** The wait a refused consume() reports, or null when it was allowed. */
function attempt(limiter: RateLimiter, name: string, key: string, limit = 2, window = 60) {
  try {
    limiter.consume(name, key, limit, window);
    return null;
  } catch (error) {
    if (!(error instanceof RateLimitedException)) throw error;
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.getStatus()).toBe(429);
    return error.retryAfterSeconds;
  }
}

describe('RateLimiter', () => {
  it('refuses once the limit is reached and allows again when the window ends', () => {
    const { limiter, advance } = limiterAt();
    expect(attempt(limiter, 'a', 'k')).toBeNull();
    expect(attempt(limiter, 'a', 'k')).toBeNull();
    expect(attempt(limiter, 'a', 'k')).toBe(60);
    advance(59_999);
    expect(attempt(limiter, 'a', 'k')).toBe(1);
    advance(1);
    expect(attempt(limiter, 'a', 'k')).toBeNull();
    expect(attempt(limiter, 'a', 'k')).toBeNull();
    expect(attempt(limiter, 'a', 'k')).toBe(60);
  });

  it('reports the remaining whole seconds, rounded up, as the wait', () => {
    const { limiter, advance } = limiterAt();
    limiter.consume('a', 'k', 1, 10);
    advance(1);
    expect(attempt(limiter, 'a', 'k', 1, 10)).toBe(10);
    advance(8_998);
    expect(attempt(limiter, 'a', 'k', 1, 10)).toBe(2);
    advance(1);
    expect(attempt(limiter, 'a', 'k', 1, 10)).toBe(1);
  });

  it('neither counts a refused request nor extends the window with it', () => {
    const { limiter, advance } = limiterAt();
    limiter.consume('a', 'k', 1, 10);
    for (let i = 0; i < 5; i += 1) {
      advance(1_000);
      expect(attempt(limiter, 'a', 'k', 1, 10)).toBe(9 - i);
    }
    advance(5_000);
    expect(attempt(limiter, 'a', 'k', 1, 10)).toBeNull();
  });

  it('keeps names and keys independent', () => {
    const { limiter } = limiterAt();
    limiter.consume('a', 'k', 1, 60);
    expect(attempt(limiter, 'a', 'k', 1, 60)).toBe(60);
    expect(attempt(limiter, 'a', 'other', 1, 60)).toBeNull();
    expect(attempt(limiter, 'b', 'k', 1, 60)).toBeNull();
  });

  it('sweeps expired windows on use, at most once per sweep interval', () => {
    const { limiter, advance } = limiterAt();
    limiter.consume('a', 'k1', 1, 1);
    limiter.consume('a', 'k2', 1, 1);
    limiter.consume('b', 'k1', 1, 3600);
    advance(2_000);
    limiter.consume('a', 'k3', 1, 1);
    expect(limiter.size).toBe(4);
    advance(RATE_LIMIT_SWEEP_INTERVAL_MS);
    limiter.consume('a', 'k4', 1, 1);
    // k1, k2 and k3 of `a` expired and are gone; `b` and the new k4 remain.
    expect(limiter.size).toBe(2);
    expect(attempt(limiter, 'b', 'k1', 1, 3600)).toBeGreaterThan(0);
  });

  it('stays within its entry bound: a new key on a full map evicts the oldest window', () => {
    const { limiter, advance } = limiterAt(1_000, 3);
    limiter.consume('a', 'k1', 1, 60);
    limiter.consume('short', 'k2', 1, 1);
    limiter.consume('a', 'k3', 1, 60);
    advance(1_000);
    // k2 has expired, but a full map is not swept for a new key: the oldest (k1) is evicted.
    limiter.consume('a', 'k4', 1, 60);
    expect(limiter.size).toBe(3);
    expect(attempt(limiter, 'a', 'k3', 1, 60)).toBeGreaterThan(0);
    expect(attempt(limiter, 'a', 'k1', 1, 60)).toBeNull();
    expect(limiter.size).toBe(3);
  });

  it('starts the next window at the request that opens it, not at the end of the last one', () => {
    const { limiter, advance } = limiterAt();
    limiter.consume('a', 'k', 1, 10);
    advance(25_000);
    expect(attempt(limiter, 'a', 'k', 1, 10)).toBeNull();
    advance(1_000);
    expect(attempt(limiter, 'a', 'k', 1, 10)).toBe(9);
  });

  it('treats a window that started again as the newest when it evicts', () => {
    const { limiter, advance } = limiterAt(1_000, 3);
    limiter.consume('short', 'k1', 1, 1);
    limiter.consume('a', 'k2', 1, 60);
    limiter.consume('a', 'k3', 1, 60);
    advance(1_000);
    // k1 expired and starts again: it is now the newest window and k2 the oldest.
    limiter.consume('short', 'k1', 1, 1);
    limiter.consume('a', 'k4', 1, 60);
    expect(attempt(limiter, 'short', 'k1', 1, 1)).toBe(1);
    expect(attempt(limiter, 'a', 'k2', 1, 60)).toBeNull();
  });

  it('uses a monotonic clock by default: a wall-clock jump moves no window', () => {
    const limiter = new RateLimiter();
    limiter.consume('a', 'k', 1, 10);
    const jump = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
    try {
      expect(attempt(limiter, 'a', 'k', 1, 10)).toBe(10);
    } finally {
      jump.mockRestore();
    }
  });

  it('refuses one name used with different values, and invalid values', () => {
    const { limiter } = limiterAt();
    limiter.consume('a', 'k', 2, 60);
    expect(() => {
      limiter.consume('a', 'k', 3, 60);
    }).toThrow('used with different values');
    expect(() => {
      limiter.consume('a', 'k', 2, 30);
    }).toThrow('used with different values');
    expect(() => {
      limiter.consume('b', 'k', 0, 60);
    }).toThrow('Invalid rate limit');
    expect(() => {
      limiter.consume('b', 'k', 1, 0.5);
    }).toThrow('Invalid rate limit');
    expect(() => {
      limiter.consume('has:colon', 'k', 1, 60);
    }).toThrow('Invalid rate limit');
    expect(() => {
      limiter.consume('', 'k', 1, 60);
    }).toThrow('Invalid rate limit');
  });

  it('keeps no key in the exception it throws', () => {
    const { limiter } = limiterAt();
    const key = 'fake-user@example.test';
    limiter.consume('a', key, 1, 60);
    let thrown: unknown;
    try {
      limiter.consume('a', key, 1, 60);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RateLimitedException);
    expect(JSON.stringify(thrown)).not.toContain(key);
    expect((thrown as Error).message).not.toContain(key);
  });

  it('names the limit that refused in the exception', () => {
    const { limiter } = limiterAt();
    limiter.consume('named-limit', 'k', 1, 60);
    let thrown: unknown;
    try {
      limiter.consume('named-limit', 'k', 1, 60);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RateLimitedException);
    expect((thrown as RateLimitedException).limitName).toBe('named-limit');
  });

  it('accepts a key of 1 to 64 characters and refuses any other without storing it', () => {
    expect(MAX_RATE_LIMIT_KEY_LENGTH).toBe(64);
    const { limiter } = limiterAt();
    limiter.consume('a', 'k', 1, 60);
    limiter.consume('a', 'k'.repeat(64), 1, 60);
    expect(limiter.size).toBe(2);
    const tooLong = 'fake-long-key-'.repeat(5);
    expect(tooLong).toHaveLength(70);
    for (const key of ['', 'k'.repeat(65), tooLong]) {
      let thrown: unknown;
      try {
        limiter.consume('a', key, 1, 60);
      } catch (error) {
        thrown = error;
      }
      // A programming error (500), not a 429.
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(RateLimitedException);
      expect((thrown as Error).message).toBe(
        'Rate limit a is used with a key that is empty or too long',
      );
    }
    expect(limiter.size).toBe(2);
  });

  it('refuses values that differ from a declared limit, on the first use of any limiter', () => {
    declareRateLimit({ name: 'declared-for-consume', limit: 2, windowSeconds: 60 });
    for (const [limit, window] of [
      [3, 60],
      [2, 30],
    ] as const) {
      const { limiter } = limiterAt();
      expect(() => {
        limiter.consume('declared-for-consume', 'k', limit, window);
      }).toThrow('used with different values');
      expect(limiter.size).toBe(0);
    }
    const { limiter } = limiterAt();
    expect(attempt(limiter, 'declared-for-consume', 'k', 2, 60)).toBeNull();
  });
});

describe('declareRateLimit', () => {
  it('returns the frozen rule, and the same one for the same values', () => {
    const rule = declareRateLimit({ name: 'declared-once', limit: 5, windowSeconds: 60 });
    expect(rule).toEqual({ name: 'declared-once', limit: 5, windowSeconds: 60 });
    expect(Object.isFrozen(rule)).toBe(true);
    expect(declareRateLimit({ name: 'declared-once', limit: 5, windowSeconds: 60 })).toBe(rule);
  });

  it('refuses a name that is already declared with another limit or window', () => {
    declareRateLimit({ name: 'declared-twice', limit: 5, windowSeconds: 60 });
    expect(() => declareRateLimit({ name: 'declared-twice', limit: 6, windowSeconds: 60 })).toThrow(
      'Rate limit declared-twice is declared with different values',
    );
    expect(() => declareRateLimit({ name: 'declared-twice', limit: 5, windowSeconds: 61 })).toThrow(
      'Rate limit declared-twice is declared with different values',
    );
    // The first declaration stands.
    expect(declareRateLimit({ name: 'declared-twice', limit: 5, windowSeconds: 60 })).toEqual({
      name: 'declared-twice',
      limit: 5,
      windowSeconds: 60,
    });
  });

  it('refuses invalid values and declares nothing for them', () => {
    expect(() => declareRateLimit({ name: 'declared-bad', limit: 0, windowSeconds: 60 })).toThrow(
      'Invalid rate limit',
    );
    expect(() => declareRateLimit({ name: 'Declared', limit: 1, windowSeconds: 60 })).toThrow(
      'Invalid rate limit',
    );
    // Not declared by the refused call, so any valid values are still free.
    expect(declareRateLimit({ name: 'declared-bad', limit: 9, windowSeconds: 9 }).limit).toBe(9);
  });
});

describe('ipKey', () => {
  it.each([
    ['an IPv4 address', '203.0.113.7', '203.0.113.7'],
    ['a mapped peer', '::ffff:127.0.0.1', '127.0.0.1'],
    ['a mapped address in hex and upper case', '::FFFF:7F00:1', '127.0.0.1'],
    ['a mapped address written out', '0:0:0:0:0:ffff:cb00:7107', '203.0.113.7'],
    ['an IPv6 address', '2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['another address of the same /64', '2001:0DB8:0001:0002::ff', '2001:db8:1:2::/64'],
    ['the IPv6 loopback', '::1', '0:0:0:0::/64'],
    ['an IPv6 address with a zero prefix group', '2001:db8::1', '2001:db8:0:0::/64'],
  ])('maps %s to one text form', (_label, address, key) => {
    expect(ipKey(address)).toBe(key);
  });

  it.each([
    ['no address', undefined],
    ['an empty value', ''],
    ['a host name', 'example.test'],
    ['an IPv4 address with a leading zero', '203.0.113.07'],
    ['a list', '203.0.113.7, 198.51.100.23'],
    ['an IPv6 address with a zone', 'fe80::1%eth0'],
  ])('maps %s to the one shared invalid key', (_label, address) => {
    expect(ipKey(address)).toBe(INVALID_IP_KEY);
  });
});

describe('@RateLimit', () => {
  it('adds up marks on a method and on its controller', () => {
    @RateLimit({ name: 'class', by: 'ip', limit: 5, windowSeconds: 60 })
    class Marked {
      @RateLimit({ name: 'per-ip', by: 'ip', limit: 2, windowSeconds: 60 })
      @RateLimit({ name: 'per-account', by: 'account', limit: 3, windowSeconds: 60 })
      route(): string {
        return 'route';
      }
    }
    // Only the method reference is read, as Nest reads context.getHandler().
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const handler: () => string = Marked.prototype.route;
    const marks = new Reflector().getAllAndMerge<{ name: string }[]>('workaholyx:rate-limits', [
      handler,
      Marked,
    ]);
    expect(marks.map((mark) => mark.name).sort()).toEqual(['class', 'per-account', 'per-ip']);
  });

  it('refuses invalid values when the mark is declared', () => {
    expect(() => RateLimit({ name: 'x', by: 'ip', limit: 0, windowSeconds: 60 })).toThrow(
      'Invalid rate limit',
    );
    expect(() => RateLimit({ name: 'x', by: 'ip', limit: 1, windowSeconds: -1 })).toThrow(
      'Invalid rate limit',
    );
    expect(() => RateLimit({ name: 'X', by: 'ip', limit: 1, windowSeconds: 1 })).toThrow(
      'Invalid rate limit',
    );
  });

  it('refuses a name already declared with other values when the mark is declared', () => {
    // Declaration is when the module that holds the route loads: the application does not start.
    RateLimit({ name: 'mark-twice', by: 'ip', limit: 5, windowSeconds: 60 });
    expect(() => RateLimit({ name: 'mark-twice', by: 'ip', limit: 10, windowSeconds: 60 })).toThrow(
      'Rate limit mark-twice is declared with different values',
    );
    expect(() =>
      RateLimit({ name: 'mark-twice', by: 'account', limit: 5, windowSeconds: 120 }),
    ).toThrow('Rate limit mark-twice is declared with different values');
    // The same values are one limit, on another route or for another kind of key.
    expect(() =>
      RateLimit({ name: 'mark-twice', by: 'account', limit: 5, windowSeconds: 60 }),
    ).not.toThrow();
    // A mark and a service's declaration share the names.
    expect(() => declareRateLimit({ name: 'mark-twice', limit: 1, windowSeconds: 60 })).toThrow(
      'Rate limit mark-twice is declared with different values',
    );
    declareRateLimit({ name: 'service-first', limit: 3, windowSeconds: 60 });
    expect(() =>
      RateLimit({ name: 'service-first', by: 'ip', limit: 4, windowSeconds: 60 }),
    ).toThrow('Rate limit service-first is declared with different values');
  });
});
