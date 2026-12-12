import {
  invalidateSignalSchema,
  subscriptionAckSchema,
  subscriptionRequestSchema,
  subscriptionRevokedSchema,
} from './index.js';

const ID = '01a24520-0d1c-7e2f-9a3b-4c5d6e7f8091';

function issues(value: unknown): { path: string; code: string }[] {
  const result = subscriptionRequestSchema.safeParse(value);
  if (result.success) return [];
  return result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code }));
}

describe('the subscribe and unsubscribe message', () => {
  it.each(['organization', 'workspace', 'board', 'card'])('accepts the scope %s', (scope) => {
    expect(subscriptionRequestSchema.parse({ scope, id: ID })).toEqual({ scope, id: ID });
  });

  it('lower-cases the ID so one room has one name', () => {
    expect(subscriptionRequestSchema.parse({ scope: 'board', id: ID.toUpperCase() }).id).toBe(ID);
  });

  it.each([
    ['an unknown key', { scope: 'board', id: ID, extra: 1 }, 'unrecognized_keys', ''],
    ['an unknown scope', { scope: 'column', id: ID }, 'invalid_value', 'scope'],
    ['the caller own room', { scope: 'user', id: ID }, 'invalid_value', 'scope'],
    ['the badge scope', { scope: 'notifications', id: ID }, 'invalid_value', 'scope'],
    ['a malformed ID', { scope: 'board', id: 'not-a-uuid' }, 'invalid_format', 'id'],
    ['a missing ID', { scope: 'board' }, 'invalid_type', 'id'],
    ['a missing scope', { id: ID }, 'invalid_value', 'scope'],
  ])('refuses %s with its field path', (_, value, code, path) => {
    expect(issues(value)).toEqual([{ path, code }]);
  });

  it.each([null, undefined, 'board', 42, []])('refuses %j as the message', (value) => {
    expect(subscriptionRequestSchema.safeParse(value).success).toBe(false);
  });
});

describe('the acknowledgement and the signals', () => {
  it('an ack is ok, or not ok with an error code', () => {
    expect(subscriptionAckSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(subscriptionAckSchema.parse({ ok: false, code: 'NOT_FOUND' })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(subscriptionAckSchema.safeParse({ ok: false }).success).toBe(false);
    expect(subscriptionAckSchema.safeParse({ ok: false, code: 'NOPE' }).success).toBe(false);
    expect(subscriptionAckSchema.safeParse({ ok: true, code: 'NOT_FOUND' }).success).toBe(false);
  });

  it('an invalidate signal holds exactly a scope, an ID and a revision or null', () => {
    const signal = { scope: 'board', id: ID, boardRevision: 42 };
    expect(invalidateSignalSchema.parse(signal)).toEqual(signal);
    expect(
      invalidateSignalSchema.parse({ ...signal, boardRevision: null }).boardRevision,
    ).toBeNull();
    expect(invalidateSignalSchema.parse({ ...signal, scope: 'notifications' }).scope).toBe(
      'notifications',
    );
    expect(invalidateSignalSchema.safeParse({ ...signal, title: 'x' }).success).toBe(false);
    expect(invalidateSignalSchema.safeParse({ ...signal, boardRevision: -1 }).success).toBe(false);
  });

  it('a revoked signal names a subscribable scope and an ID only', () => {
    expect(subscriptionRevokedSchema.parse({ scope: 'card', id: ID })).toEqual({
      scope: 'card',
      id: ID,
    });
    expect(subscriptionRevokedSchema.safeParse({ scope: 'notifications', id: ID }).success).toBe(
      false,
    );
    expect(subscriptionRevokedSchema.safeParse({ scope: 'card', id: ID, why: 'x' }).success).toBe(
      false,
    );
  });
});
