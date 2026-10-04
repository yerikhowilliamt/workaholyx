// The identity schema on real PostgreSQL (ERD §2.1, §5.1; B1.1): every
// constraint is proven by the database rejecting a row, not by reading the
// migration.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { SqlState, sqlState } from '../database/sql-state.js';
import { createWorkerClient } from '../testing/integration/database.js';
import {
  createAuthToken,
  createPasswordCredential,
  createSession,
  createUser,
  randomVerifier,
} from '../testing/integration/identity-factories.js';
import { uuidv7 } from '../database/uuidv7.js';

/**
 * restrict_violation: PostgreSQL raises it for ON DELETE RESTRICT, where NO
 * ACTION would raise foreign_key_violation (23503), so it also proves the mode.
 */
const RESTRICT_VIOLATION = '23001';

let db: PrismaClient;

beforeAll(() => {
  db = createWorkerClient();
});

afterAll(async () => {
  await db.$disconnect();
});

async function rejectionState(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (error) {
    return sqlState(error) ?? 'not a database error';
  }
  return undefined;
}

describe('users', () => {
  it('rejects two emails that differ only by case', async () => {
    await createUser(db, { email: 'Ada.Lovelace@Example.test' });

    expect(await rejectionState(createUser(db, { email: 'ada.lovelace@example.TEST' }))).toBe(
      SqlState.uniqueViolation,
    );
    expect(await db.user.count()).toBe(1);
  });

  it('finds a user by email regardless of case', async () => {
    const user = await createUser(db, { email: 'Grace@Example.test' });

    const found = await db.user.findUnique({ where: { email: 'GRACE@example.test' } });
    expect(found?.id).toBe(user.id);
  });

  it('rejects a blank name', async () => {
    expect(await rejectionState(createUser(db, { name: '   ' }))).toBe(SqlState.checkViolation);
    expect(await rejectionState(createUser(db, { name: '' }))).toBe(SqlState.checkViolation);
  });

  it('accepts 100 code points and rejects 101', async () => {
    await createUser(db, { name: 'a'.repeat(100) });
    // 100 astral characters are 200 UTF-16 units: the limit counts code points.
    // U+1D400 MATHEMATICAL BOLD CAPITAL A, an astral character that is not an emoji.
    await createUser(db, { name: '\u{1D400}'.repeat(100) });

    expect(await rejectionState(createUser(db, { name: 'a'.repeat(101) }))).toBe(
      SqlState.checkViolation,
    );
    expect(await db.user.count()).toBe(2);
  });
});

describe('token verifiers', () => {
  it('rejects a duplicate auth token verifier', async () => {
    const user = await createUser(db);
    const tokenVerifier = randomVerifier();
    await createAuthToken(db, { userId: user.id, tokenVerifier });

    expect(
      await rejectionState(
        createAuthToken(db, { userId: user.id, tokenVerifier, purpose: 'PASSWORD_RESET' }),
      ),
    ).toBe(SqlState.uniqueViolation);
  });

  it('rejects a duplicate session verifier', async () => {
    const user = await createUser(db);
    const other = await createUser(db);
    const tokenVerifier = randomVerifier();
    await createSession(db, { userId: user.id, tokenVerifier });

    expect(await rejectionState(createSession(db, { userId: other.id, tokenVerifier }))).toBe(
      SqlState.uniqueViolation,
    );
  });
});

describe('google_identities', () => {
  function link(userId: string, providerSubject: string) {
    return db.googleIdentity.create({
      data: { id: uuidv7(), userId, providerSubject, emailAtLink: null },
    });
  }

  it('rejects one Google subject linked to two users', async () => {
    const first = await createUser(db);
    const second = await createUser(db);
    await link(first.id, 'google-subject-1');

    expect(await rejectionState(link(second.id, 'google-subject-1'))).toBe(
      SqlState.uniqueViolation,
    );
  });

  it('rejects a second Google identity for one user', async () => {
    const user = await createUser(db);
    await link(user.id, 'google-subject-1');

    expect(await rejectionState(link(user.id, 'google-subject-2'))).toBe(SqlState.uniqueViolation);
  });
});

describe('foreign keys to users', () => {
  it('refuses to delete a user that any identity row references', async () => {
    const referencing = [
      (userId: string): Promise<unknown> => createPasswordCredential(db, { userId }),
      (userId: string): Promise<unknown> =>
        db.googleIdentity.create({
          data: { id: uuidv7(), userId, providerSubject: `subject-${userId}` },
        }),
      (userId: string): Promise<unknown> => createAuthToken(db, { userId }),
      (userId: string): Promise<unknown> => createSession(db, { userId }),
    ];

    for (const insert of referencing) {
      const user = await createUser(db);
      await insert(user.id);

      expect(await rejectionState(db.user.delete({ where: { id: user.id } }))).toBe(
        RESTRICT_VIOLATION,
      );
      expect(await db.user.count({ where: { id: user.id } })).toBe(1);
    }
  });

  it('declares every FK to users ON DELETE RESTRICT (ERD §5.1)', async () => {
    const rows = await db.$queryRaw<{ table: string; on_delete: string }[]>`
      SELECT conrelid::regclass::text AS table, confdeltype::text AS on_delete
      FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'users'::regclass
      ORDER BY 1`;

    // Identity (§2.1), then the governance references to users (§2.2, §3.2,
    // §3.7: creators, members, inviter and acceptor, event actor; B1.14).
    expect(rows).toEqual([
      { table: 'auth_tokens', on_delete: 'r' },
      { table: 'google_identities', on_delete: 'r' },
      { table: 'invitations', on_delete: 'r' },
      { table: 'invitations', on_delete: 'r' },
      { table: 'membership_events', on_delete: 'r' },
      { table: 'organization_memberships', on_delete: 'r' },
      { table: 'organizations', on_delete: 'r' },
      { table: 'password_credentials', on_delete: 'r' },
      { table: 'sessions', on_delete: 'r' },
      { table: 'workspace_memberships', on_delete: 'r' },
      { table: 'workspaces', on_delete: 'r' },
    ]);
  });
});

describe('schema objects', () => {
  it('has the citext extension and every AuthTokenPurpose value (ERD §2.8)', async () => {
    const extensions = await db.$queryRaw<{ extname: string }[]>`
      SELECT extname FROM pg_extension WHERE extname = 'citext'`;
    expect(extensions).toHaveLength(1);

    const values = await db.$queryRaw<{ value: string }[]>`
      SELECT unnest(enum_range(NULL::auth_token_purpose))::text AS value`;
    expect(values.map((v) => v.value)).toEqual([
      'EMAIL_VERIFICATION',
      'PASSWORD_RESET',
      'GOOGLE_LINK',
    ]);
  });
});
