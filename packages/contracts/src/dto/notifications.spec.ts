// Imported through the package entry, so the test also proves every name is exported.
import { inboxPageQuerySchema, PAGE_LIMIT } from '../index.js';

describe('inboxPageQuerySchema', () => {
  it('defaults the limit and takes a base64url cursor as it is', () => {
    expect(inboxPageQuerySchema.parse({})).toEqual({ limit: PAGE_LIMIT.default });
    expect(inboxPageQuerySchema.parse({ limit: '2', cursor: 'MjAy_Ni-x' })).toEqual({
      limit: 2,
      cursor: 'MjAy_Ni-x',
    });
    expect(inboxPageQuerySchema.parse({ cursor: 'a'.repeat(128) }).cursor).toHaveLength(128);
  });

  it.each([[''], ['a'.repeat(129)], ['abc='], ['ab+c'], ['ab/c'], ['ab c'], [['a', 'b']]])(
    'rejects the cursor %p',
    (cursor) => {
      expect(inboxPageQuerySchema.safeParse({ cursor }).success).toBe(false);
    },
  );

  it('keeps the limit rules and rejects an unknown key', () => {
    expect(inboxPageQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(inboxPageQuerySchema.safeParse({ after: 'x' }).success).toBe(false);
  });
});
