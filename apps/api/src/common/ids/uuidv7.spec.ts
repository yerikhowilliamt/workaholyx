import { randomFillSync } from 'node:crypto';
import { createUuidV7Generator, uuidv7, uuidv7Timestamp, type UuidV7Sources } from './uuidv7';

const MAX_TIMESTAMP = 2 ** 48 - 1;
const SAMPLE_SIZE = 10_000;

/** A generator whose clock returns the given values in turn, then repeats the last one. */
function generatorWithClock(
  values: number[],
  randomBytes: UuidV7Sources['randomBytes'] = (target) => {
    randomFillSync(target);
  },
): () => string {
  let index = 0;
  const now = (): number => {
    const value = values[Math.min(index, values.length - 1)];
    index += 1;
    if (value === undefined) throw new Error('clock has no values');
    return value;
  };
  return createUuidV7Generator({ now, randomBytes });
}

function generate(generator: () => string, count: number): string[] {
  return Array.from({ length: count }, () => generator());
}

function bytesOf(id: string): Buffer {
  return Buffer.from(id.replaceAll('-', ''), 'hex');
}

function counterOf(id: string): number {
  return bytesOf(id).readUInt16BE(6) & 0xfff;
}

function expectStrictlyIncreasing(ids: string[]): void {
  for (let i = 1; i < ids.length; i += 1) {
    const previous = ids[i - 1] ?? '';
    const current = ids[i] ?? '';
    // Lowercase hex strings sort exactly like their bytes; check both orders.
    expect(current > previous).toBe(true);
    expect(Buffer.compare(bytesOf(current), bytesOf(previous))).toBe(1);
  }
}

const fill =
  (byte: number): UuidV7Sources['randomBytes'] =>
  (target) => {
    target.fill(byte);
  };

describe('uuidv7 version and variant bits (RFC 9562 §5.7)', () => {
  it('sets version 7 and variant 10 on every generated ID', () => {
    for (const id of generate(uuidv7, SAMPLE_SIZE)) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      const bytes = bytesOf(id);
      expect(bytes.readUInt8(6) >> 4).toBe(0b0111);
      expect(bytes.readUInt8(8) >> 6).toBe(0b10);
    }
  });

  it('places timestamp, version, counter, variant and random bits at their RFC offsets', () => {
    // Timestamp of the RFC 9562 Appendix A.6 example; random bytes chosen so every field is visible.
    const random = Buffer.from([0x04, 0xc3, 0xd8, 0xc4, 0xdc, 0x0c, 0x0c, 0x07, 0x39, 0x8f]);
    const generator = generatorWithClock([0x017f22e279b0], (target) => {
      random.copy(target);
    });

    // counter = 0x04c3 & 0x7ff; variant byte = 0x80 | (0xd8 & 0x3f).
    expect(generator()).toBe('017f22e2-79b0-74c3-98c4-dc0c0c07398f');
  });

  it('keeps all 62 bits of rand_b random between IDs of the same millisecond', () => {
    const ids = generate(generatorWithClock([1_700_000_000_000]), 1_000);
    const randB = new Set(ids.map((id) => id.slice(19)));
    expect(randB.size).toBe(ids.length);
  });
});

describe('uuidv7 ordering of IDs generated in sequence', () => {
  it('increases strictly with the system clock', () => {
    expectStrictlyIncreasing(generate(uuidv7, SAMPLE_SIZE));
  });

  it('increases strictly within one millisecond, across counter overflow', () => {
    const fixed = 1_700_000_000_000;
    // The counter starts at most at 0x7ff, so 5000 IDs overflow it at least once.
    const ids = generate(generatorWithClock([fixed]), 5_000);

    expectStrictlyIncreasing(ids);
    const timestamps = ids.map((id) => uuidv7Timestamp(id).getTime());
    expect(Math.min(...timestamps)).toBe(fixed);
    expect(Math.max(...timestamps)).toBeGreaterThan(fixed);
    expect(Math.max(...timestamps)).toBeLessThanOrEqual(fixed + 3);
  });

  it('moves to the next millisecond exactly when the counter passes 0xfff', () => {
    const fixed = 1_700_000_000_000;
    // Random bytes 0xff seed the counter at 0x7ff: 0x7ff..0xfff is 2049 IDs in the same millisecond.
    const ids = generate(generatorWithClock([fixed], fill(0xff)), 2_051);

    expectStrictlyIncreasing(ids);
    expect(counterOf(ids[0] ?? '')).toBe(0x7ff);
    expect(counterOf(ids[2_048] ?? '')).toBe(0xfff);
    expect(uuidv7Timestamp(ids[2_048] ?? '').getTime()).toBe(fixed);
    expect(counterOf(ids[2_049] ?? '')).toBe(0x7ff);
    expect(uuidv7Timestamp(ids[2_049] ?? '').getTime()).toBe(fixed + 1);
    expect(counterOf(ids[2_050] ?? '')).toBe(0x800);
  });

  it('increases strictly when the clock moves backwards', () => {
    const ids = generate(generatorWithClock([5_000, 5_000, 4_999, 1_000, 5_000, 5_001, 6_000]), 7);

    expectStrictlyIncreasing(ids);
    expect(ids.map((id) => uuidv7Timestamp(id).getTime())).toEqual([
      5_000, 5_000, 5_000, 5_000, 5_000, 5_001, 6_000,
    ]);
  });

  it('reseeds the counter from the random source in a new millisecond', () => {
    const [first, second] = generate(generatorWithClock([1_000, 1_001], fill(0x00)), 2);
    expect(counterOf(first ?? '')).toBe(0);
    expect(counterOf(second ?? '')).toBe(0);
  });
});

describe('uuidv7Timestamp', () => {
  it.each([0, 1, 1_645_557_742_000, 1_700_000_000_123, MAX_TIMESTAMP])(
    'returns the injected clock value %d',
    (now) => {
      const id = generatorWithClock([now])();
      expect(uuidv7Timestamp(id).getTime()).toBe(now);
    },
  );

  it('returns the system time at generation', () => {
    const before = Date.now();
    const id = uuidv7();
    const after = Date.now();

    const timestamp = uuidv7Timestamp(id).getTime();
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(after);
  });

  it('reads the RFC 9562 Appendix A.6 example as 2022-02-22T19:22:22.000Z', () => {
    expect(uuidv7Timestamp('017f22e2-79b0-7cc3-98c4-dc0c0c07398f').toISOString()).toBe(
      '2022-02-22T19:22:22.000Z',
    );
  });

  it.each([
    ['a version 4 UUID', '550e8400-e29b-41d4-a716-446655440000'],
    ['a wrong variant', '017f22e2-79b0-7cc3-c8c4-dc0c0c07398f'],
    ['uppercase hex', '017F22E2-79B0-7CC3-98C4-DC0C0C07398F'],
    ['no hyphens', '017f22e279b07cc398c4dc0c0c07398f'],
    ['braces', '{017f22e2-79b0-7cc3-98c4-dc0c0c07398f}'],
    ['an empty string', ''],
  ])('rejects %s', (_label, id) => {
    expect(() => uuidv7Timestamp(id)).toThrow(TypeError);
  });
});

describe('uuidv7 clock range', () => {
  it.each([-1, MAX_TIMESTAMP + 1, 1.5, Number.NaN])('rejects the clock value %d', (now) => {
    expect(() => generatorWithClock([now])()).toThrow(RangeError);
  });

  it('throws instead of wrapping when the counter overflows past the last 48-bit millisecond', () => {
    const generator = generatorWithClock([MAX_TIMESTAMP], fill(0xff));
    generate(generator, 2_049);
    expect(() => generator()).toThrow(RangeError);
  });
});
