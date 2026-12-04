// Imported through the package entry, so the test also proves every name is exported.
import { operationIdSchema, operationReceiptSchema } from '../index.js';

const V7 = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const TIME = '2026-12-04T03:10:00.000Z';

describe('operationIdSchema', () => {
  it('accepts a UUIDv7 in lowercase canonical form, unchanged', () => {
    expect(operationIdSchema.parse(V7)).toBe(V7);
  });

  it.each([
    ['a UUIDv4', '0190a5f2-7c3b-4d4e-8f00-000000000001'],
    ['an uppercase UUIDv7', V7.toUpperCase()],
    ['a UUIDv7 with another variant', '0190a5f2-7c3b-7d4e-cf00-000000000001'],
    ['a UUIDv7 without hyphens', V7.replaceAll('-', '')],
    ['a UUIDv7 in braces', `{${V7}}`],
    ['a truncated UUIDv7', V7.slice(0, -1)],
    ['an empty string', ''],
  ])('rejects %s', (_case, value) => {
    expect(operationIdSchema.safeParse(value).success).toBe(false);
  });

  it('rejects a value that is not a string', () => {
    expect(operationIdSchema.safeParse(7).success).toBe(false);
  });
});

describe('operationReceiptSchema', () => {
  const applied = {
    operationId: V7,
    status: 'APPLIED',
    outcomeCode: 'OK',
    resultRef: { cardId: V7, version: 4 },
    registeredAt: TIME,
  };

  it('accepts an applied receipt and a tombstone', () => {
    expect(operationReceiptSchema.parse(applied)).toEqual(applied);
    const tombstone = {
      ...applied,
      status: 'NOT_APPLIED',
      outcomeCode: 'NOT_APPLIED',
      resultRef: null,
    };
    expect(operationReceiptSchema.parse(tombstone)).toEqual(tombstone);
  });

  it('rejects an operation ID that is not a lowercase UUIDv7', () => {
    for (const operationId of [V7.toUpperCase(), '0190a5f2-7c3b-4d4e-8f00-000000000001']) {
      expect(operationReceiptSchema.safeParse({ ...applied, operationId }).success).toBe(false);
    }
  });

  it('rejects a field the contract does not list', () => {
    expect(operationReceiptSchema.safeParse({ ...applied, commandType: 'x' }).success).toBe(false);
  });

  it('rejects an unknown status and text in the result reference', () => {
    expect(operationReceiptSchema.safeParse({ ...applied, status: 'UNKNOWN' }).success).toBe(false);
    expect(
      operationReceiptSchema.safeParse({ ...applied, resultRef: { title: 'Card title' } }).success,
    ).toBe(false);
  });
});
