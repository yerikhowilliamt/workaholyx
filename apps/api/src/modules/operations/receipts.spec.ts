import { randomFillSync } from 'node:crypto';
import { CONFIGURED_VALUES } from '../../common/config/configured-values';
import { ApiException } from '../../common/http/exception.filter';
import { createUuidV7Generator } from '../../common/ids/uuidv7';
import * as receipts from './receipts';
import {
  answerOutcome,
  assertWithinHorizon,
  executeOnce,
  type Outcome,
  payloadHash,
} from './receipts';
import type { Prisma } from '../../generated/prisma/client';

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

  it('accepts every JSON value: null, booleans, numbers, strings, arrays and plain objects', () => {
    const json = {
      a: null,
      b: true,
      c: -1.5,
      d: 'x',
      e: [null, false, 0],
      f: Object.create(null) as object,
    };
    expect(payloadHash('test.command', { cardId: CARD }, json)).toHaveLength(32);
  });

  it('treats a property whose value is undefined as absent, as JSON does', () => {
    const hash = (value: Record<string, unknown>) =>
      payloadHash('test.command', { cardId: CARD }, value);
    expect(hash({ a: 1, b: undefined }).equals(hash({ a: 1 }))).toBe(true);
  });

  // Each of these would otherwise serialise to the same text as another value ({} or null).
  it.each([
    ['a Date', new Date(0)],
    ['a Map', new Map([['a', 1]])],
    ['a Set', new Set([1])],
    ['a class instance', new URL('https://example.test')],
    ['a bigint', 1n],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['undefined in an array', [undefined]],
    // eslint-disable-next-line no-sparse-arrays -- the hole is the case under test
    ['a hole in an array', [1, , 2]],
  ])('throws for %s rather than hash it', (_case, value) => {
    expect(() => payloadHash('test.command', { cardId: CARD }, { value })).toThrow(
      'A payload value has no canonical JSON form',
    );
  });
});

describe('executeOnce, the stored result reference (System Design §4.8.4)', () => {
  const CARD = '0190a5f2-7c3b-7d4e-8f00-000000000001';
  const intent = {
    operationId: idAt(NOW),
    actorUserId: CARD,
    commandType: 'test.command',
    payloadHash: Buffer.alloc(32),
    targetType: 'card',
    targetId: CARD,
    cardId: CARD,
  };

  // Only what the check needs, which runs before the completing UPDATE: the provisional insert
  // answers that the ID is new, and the UPDATE is recorded. No database claim rests on it.
  function run(outcome: Outcome): { completed: jest.Mock; done: Promise<unknown> } {
    const completed = jest.fn().mockResolvedValue(1);
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: intent.operationId }]),
      $executeRaw: completed,
    } as unknown as Prisma.TransactionClient;
    return { completed, done: executeOnce(tx, intent, () => Promise.resolve(outcome)) };
  }

  it('stores IDs and non-negative integer versions', async () => {
    const { completed, done } = run({ status: 'APPLIED', resultRef: { cardId: CARD, version: 0 } });
    await expect(done).resolves.toEqual({
      status: 'APPLIED',
      resultRef: { cardId: CARD, version: 0 },
    });
    expect(completed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a text', { cardId: CARD, title: 'Card title' }],
    ['an uppercase ID', { cardId: CARD.toUpperCase() }],
    ['a negative number', { version: -1 }],
    ['a fraction', { version: 1.5 }],
    ['an unsafe integer', { version: Number.MAX_SAFE_INTEGER + 1 }],
  ])('refuses %s before anything is written', async (_case, resultRef) => {
    const { completed, done } = run({ status: 'APPLIED', resultRef });
    await expect(done).rejects.toThrow('not an ID or a version');
    expect(completed).not.toHaveBeenCalled();
  });

  it('stores the field path of a refusal and refuses anything else there', async () => {
    const stored = run({
      status: 'REJECTED',
      code: 'ASSIGNMENT_INVALID',
      field: 'body.reviewerUserId',
    });
    await expect(stored.done).resolves.toMatchObject({ field: 'body.reviewerUserId' });
    const text = run({ status: 'REJECTED', code: 'ASSIGNMENT_INVALID', field: 'Card title' });
    await expect(text.done).rejects.toThrow('invalid field path');
    expect(text.completed).not.toHaveBeenCalled();
  });

  it('answers a refusal with its code and its field path', () => {
    let thrown: unknown;
    try {
      answerOutcome({
        status: 'REJECTED',
        code: 'ASSIGNMENT_INVALID',
        field: 'body.assigneeUserId',
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApiException);
    expect(thrown).toMatchObject({ code: 'ASSIGNMENT_INVALID', field: 'body.assigneeUserId' });
  });
});

describe('the module surface', () => {
  // A command reaches registration and completion only through executeOnce, which never commits
  // a provisional row; reconciliation has its own insert.
  it('exports neither registerReceipt nor completeReceipt', () => {
    expect(Object.keys(receipts).sort()).toEqual([
      'RECONCILE_COMMAND_TYPE',
      'answerOutcome',
      'assertWithinHorizon',
      'executeOnce',
      'payloadHash',
      'reconcileReceipt',
    ]);
  });
});
