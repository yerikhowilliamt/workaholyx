import { randomFillSync } from 'node:crypto';
import { CONFIGURED_VALUES } from '../../common/config/configured-values';
import { ApiException } from '../../common/http/exception.filter';
import { createUuidV7Generator } from '../../common/ids/uuidv7';
import { assertWithinHorizon, payloadHash } from './receipts';

const NOW = Date.UTC(2026, 11, 4, 3, 10, 0, 0);
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const LIMITS = CONFIGURED_VALUES.operationIds;

/** A UUIDv7 whose embedded time is `ms`. */
const idAt = (ms: number): string =>
  createUuidV7Generator({
    now: () => ms,
    randomBytes: (target) => {
      randomFillSync(target);
    },
  })();

function codeOf(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (error: unknown) {
    if (error instanceof ApiException) return error.code;
    throw error;
  }
}

describe('assertWithinHorizon (System Design §4.8.4, V-17)', () => {
  it('uses the configured values: 24 hours back, 10 minutes ahead', () => {
    expect(LIMITS).toMatchObject({ maxAgeSeconds: 24 * 3600, maxFutureSeconds: 10 * 60 });
  });

  it.each([
    ['now', NOW],
    ['exactly 24 hours old', NOW - 24 * HOUR_MS],
    ['exactly 10 minutes ahead', NOW + 10 * MINUTE_MS],
  ])('accepts an ID issued %s', (_case, issued) => {
    expect(
      codeOf(() => {
        assertWithinHorizon(idAt(issued), NOW, LIMITS);
      }),
    ).toBeUndefined();
  });

  it.each([
    ['one millisecond more than 24 hours old', NOW - 24 * HOUR_MS - 1],
    ['one millisecond more than 10 minutes ahead', NOW + 10 * MINUTE_MS + 1],
  ])('rejects an ID issued %s with OPERATION_EXPIRED', (_case, issued) => {
    expect(
      codeOf(() => {
        assertWithinHorizon(idAt(issued), NOW, LIMITS);
      }),
    ).toBe('OPERATION_EXPIRED');
  });
});

describe('payloadHash', () => {
  const CARD = '0190a5f2-7c3b-7d4e-8f00-000000000001';
  const OTHER_CARD = '0190a5f2-7c3b-7d4e-8f00-000000000002';
  const body = { operationId: idAt(NOW), note: 'a', nested: { b: 1, a: [2, { y: 1, x: 2 }] } };
  const base = payloadHash('test.command', { cardId: CARD }, body);

  it('is a SHA-256 digest', () => {
    expect(base).toHaveLength(32);
  });

  it('is equal for bodies that differ only in key order', () => {
    const reordered = {
      nested: { a: [2, { x: 2, y: 1 }], b: 1 },
      note: 'a',
      operationId: body.operationId,
    };
    expect(payloadHash('test.command', { cardId: CARD }, reordered).equals(base)).toBe(true);
  });

  it('leaves the operation ID out', () => {
    const otherId = { ...body, operationId: idAt(NOW + 1) };
    expect(payloadHash('test.command', { cardId: CARD }, otherId).equals(base)).toBe(true);
    const withoutId = Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== 'operationId'),
    );
    expect(payloadHash('test.command', { cardId: CARD }, withoutId).equals(base)).toBe(true);
  });

  it.each([
    ['a value', 'test.command', { cardId: CARD }, { ...body, note: 'b' }],
    ['a nested value', 'test.command', { cardId: CARD }, { ...body, nested: { b: 2, a: [2] } }],
    ['the command type', 'test.other', { cardId: CARD }, body],
    ['a target ID', 'test.command', { cardId: OTHER_CARD }, body],
  ])('differs when %s differs', (_case, commandType, targets, changed) => {
    expect(payloadHash(commandType, targets, changed).equals(base)).toBe(false);
  });
});
