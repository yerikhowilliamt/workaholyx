import { describe, expect, it } from '@jest/globals';

import { createUuidv7Generator, uuidv7, uuidv7Timestamp } from './uuidv7.js';

const UUIDV7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Lower-case hex strings compare in the same order as the 16 bytes, which is
// also PostgreSQL's order for the uuid type.
function expectStrictlyIncreasing(ids: readonly string[]): void {
  for (let i = 1; i < ids.length; i += 1) {
    const previous = ids[i - 1] ?? '';
    const current = ids[i] ?? '';
    expect(previous < current).toBe(true);
  }
}

function fixedClock(times: readonly number[]): () => number {
  let call = 0;
  return () => times[Math.min(call++, times.length - 1)] ?? 0;
}

const fillWith =
  (byte: number) =>
  (buffer: Uint8Array): void => {
    buffer.fill(byte);
  };

describe('uuidv7', () => {
  it('produces RFC 9562 version 7, variant 10xx UUIDs', () => {
    for (let i = 0; i < 100; i += 1) {
      expect(uuidv7()).toMatch(UUIDV7_PATTERN);
    }
  });

  it('is strictly increasing and unique across many calls in the same milliseconds', () => {
    const ids = Array.from({ length: 10_000 }, () => uuidv7());
    expectStrictlyIncreasing(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('orders by time first: a later millisecond sorts after an earlier one', () => {
    // 0xff random bytes give the highest possible counter seed at 1000 ms.
    const generate = createUuidv7Generator({
      now: fixedClock([1_000, 1_001]),
      randomFill: fillWith(0xff),
    });
    const first = generate();
    const second = generate();
    expect(first < second).toBe(true);
    expect(uuidv7Timestamp(second).getTime()).toBe(1_001);
  });

  it('stays increasing when the clock stands still or goes backwards', () => {
    const generate = createUuidv7Generator({
      now: fixedClock([5_000, 5_000, 4_000, 3_000, 5_000]),
    });
    const ids = Array.from({ length: 5 }, () => generate());
    expectStrictlyIncreasing(ids);
    // The embedded time never goes back with the clock.
    expect(ids.map((id) => uuidv7Timestamp(id).getTime())).toEqual([
      5_000, 5_000, 5_000, 5_000, 5_000,
    ]);
  });

  it('advances the timestamp by one millisecond when the counter is exhausted', () => {
    // A 3-bit counter with 0xff random bytes starts at seed 3 (top bit clear)
    // and reaches its maximum, 7, after four increments.
    const generate = createUuidv7Generator({
      now: () => 7_000,
      randomFill: fillWith(0xff),
      counterBits: 3,
    });
    const ids = Array.from({ length: 6 }, () => generate());
    expectStrictlyIncreasing(ids);
    expect(ids.map((id) => uuidv7Timestamp(id).getTime())).toEqual([
      7_000, 7_000, 7_000, 7_000, 7_000, 7_001,
    ]);
  });

  it('rejects an out-of-range counter width', () => {
    expect(() => createUuidv7Generator({ counterBits: 1 })).toThrow(RangeError);
    expect(() => createUuidv7Generator({ counterBits: 43 })).toThrow(RangeError);
  });

  it('embeds the current time', () => {
    const before = Date.now();
    const id = uuidv7();
    const after = Date.now();
    const embedded = uuidv7Timestamp(id).getTime();
    expect(embedded).toBeGreaterThanOrEqual(before);
    expect(embedded).toBeLessThanOrEqual(after);
  });

  it('rejects a clock outside the 48-bit millisecond range', () => {
    expect(createUuidv7Generator({ now: () => 2 ** 48 })).toThrow(RangeError);
    expect(createUuidv7Generator({ now: () => Number.NaN })).toThrow(RangeError);
  });
});

describe('uuidv7Timestamp', () => {
  it('extracts the embedded Unix milliseconds', () => {
    const ms = Date.UTC(2026, 8, 25, 7, 30, 15, 123);
    const generate = createUuidv7Generator({ now: () => ms });
    expect(uuidv7Timestamp(generate()).toISOString()).toBe('2026-09-25T07:30:15.123Z');
  });

  it('reads the RFC 9562 test vector', () => {
    // RFC 9562 Appendix A.6: 2022-02-22T19:22:22.000Z (0x017F22E279B0).
    expect(uuidv7Timestamp('017F22E2-79B0-7CC3-98C4-DC0C0C07398F').toISOString()).toBe(
      '2022-02-22T19:22:22.000Z',
    );
  });

  it.each([
    ['a UUIDv4', '9b2e4f0a-3c1d-4e5f-8a6b-7c8d9e0f1a2b'],
    ['a wrong variant', '017f22e2-79b0-7cc3-c8c4-dc0c0c07398f'],
    ['a malformed string', '017f22e279b07cc398c4dc0c0c07398f'],
    ['an empty string', ''],
  ])('rejects %s', (_label, id) => {
    expect(() => uuidv7Timestamp(id)).toThrow(TypeError);
  });
});
