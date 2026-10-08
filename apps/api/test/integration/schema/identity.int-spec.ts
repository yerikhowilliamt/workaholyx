// B1.2 identity schema (ERD §2.1, §3.1) on real PostgreSQL. Every object has one write PostgreSQL
// must reject (SQLSTATE plus constraint name or message) and one it must accept. Rows are inserted
// with raw SQL; the catalog readers prove the shape that a rejected write cannot (column types,
// primary key, foreign key delete action).
import { randomBytes } from 'node:crypto';
import { uuidv7 } from '../../../src/common/ids/uuidv7';
import { insertUser } from '../../support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../support/schema';
import { connectTestDatabase, type TestDatabase } from '../database';

jest.setTimeout(30_000);

const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const FOREIGN_KEY_VIOLATION = '23503';
// ON DELETE RESTRICT raises restrict_violation; NO ACTION would raise 23503 at statement end.
const RESTRICT_VIOLATION = '23001';
const INVALID_TEXT = '22P02';

let db: TestDatabase;
let schema: SchemaSession;

beforeAll(async () => {
  db = await connectTestDatabase();
  schema = await openSchemaSession(db);
});

afterAll(async () => {
  await schema.close();
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
});

const INSERT_PASSWORD =
  'INSERT INTO password_credentials (user_id, password_hash, updated_at) VALUES ($1, $2, now())';
const INSERT_GOOGLE =
  'INSERT INTO google_identities (id, user_id, provider_subject) VALUES ($1, $2, $3)';
const INSERT_TOKEN = `INSERT INTO auth_tokens (id, user_id, purpose, token_verifier, token_key_version, expires_at)
  VALUES ($1, $2, $3, $4, 1, now() + interval '1 hour')`;
const INSERT_SESSION = `INSERT INTO sessions (id, user_id, token_verifier, expires_at, last_seen_at)
  VALUES ($1, $2, $3, now() + interval '30 days', now())`;
const INSERT_USER_NAMED =
  'INSERT INTO users (id, email, name, updated_at) VALUES ($1, $2, $3, now())';

function verifier(): Buffer {
  return randomBytes(32);
}

async function count(table: string): Promise<number> {
  const result = await schema.client.query<{ count: string }>(`SELECT count(*) FROM ${table}`);
  return Number(result.rows[0]?.count);
}

describe('citext extension and column types (ERD §1.1, §2.1)', () => {
  it('has the citext extension installed', async () => {
    const result = await schema.client.query(`SELECT 1 FROM pg_extension WHERE extname = 'citext'`);
    expect(result.rowCount).toBe(1);
  });

  it('stores User.email as NOT NULL citext and GoogleIdentity.emailAtLink as nullable citext', async () => {
    const users = await schema.columns('users');
    expect(users.find((column) => column.name === 'email')).toMatchObject({
      type: 'citext',
      nullable: false,
    });
    const google = await schema.columns('google_identities');
    expect(google.find((column) => column.name === 'email_at_link')).toMatchObject({
      type: 'citext',
      nullable: true,
    });
  });
});

describe('AuthTokenPurpose (ERD §2.8)', () => {
  it('has the three values in the ERD order', async () => {
    expect(await schema.enumValues('auth_token_purpose')).toEqual([
      'EMAIL_VERIFICATION',
      'PASSWORD_RESET',
      'GOOGLE_LINK',
    ]);
  });

  it('rejects a value outside the enum', async () => {
    const userId = await insertUser(schema.client);
    await schema.expectViolation(INSERT_TOKEN, [uuidv7(), userId, 'BOGUS', verifier()], {
      code: INVALID_TEXT,
      message: 'invalid input value for enum auth_token_purpose: "BOGUS"',
    });
    expect(await count('auth_tokens')).toBe(0);
  });

  it.each(['EMAIL_VERIFICATION', 'PASSWORD_RESET', 'GOOGLE_LINK'])(
    'accepts %s',
    async (purpose) => {
      const userId = await insertUser(schema.client);
      await schema.client.query(INSERT_TOKEN, [uuidv7(), userId, purpose, verifier()]);
      expect(await count('auth_tokens')).toBe(1);
    },
  );
});

describe('User.email unique, case-insensitive (ERD §2.1)', () => {
  it('rejects an email that differs only in case', async () => {
    await insertUser(schema.client, { email: 'Ada@Example.test' });
    await schema.expectViolation(INSERT_USER_NAMED, [uuidv7(), 'ada@example.TEST', 'Other'], {
      code: UNIQUE_VIOLATION,
      constraint: 'users_email_key',
    });
    expect(await count('users')).toBe(1);
  });

  it('accepts a different email and finds a row by a differently cased email', async () => {
    const first = await insertUser(schema.client, { email: 'ada@example.test' });
    await insertUser(schema.client, { email: 'grace@example.test' });
    const found = await schema.client.query<{ id: string }>(
      `SELECT id FROM users WHERE email = 'ADA@EXAMPLE.TEST'`,
    );
    expect(found.rows.map((row) => row.id)).toEqual([first]);
  });
});

describe('User.name nonblank and at most 100 code points (ERD §2.1, §1.1)', () => {
  it.each([
    ['empty', ''],
    ['blank', '   '],
  ])('rejects a %s name', async (_label, name) => {
    await schema.expectViolation(INSERT_USER_NAMED, [uuidv7(), 'a@example.test', name], {
      code: CHECK_VIOLATION,
      constraint: 'users_name_nonblank',
    });
    expect(await count('users')).toBe(0);
  });

  it('rejects a name of 101 characters', async () => {
    await schema.expectViolation(INSERT_USER_NAMED, [uuidv7(), 'a@example.test', 'a'.repeat(101)], {
      code: CHECK_VIOLATION,
      constraint: 'users_name_max_length',
    });
    expect(await count('users')).toBe(0);
  });

  it('accepts a name of 100 ASCII characters', async () => {
    await insertUser(schema.client, { name: 'a'.repeat(100) });
    expect(await count('users')).toBe(1);
  });

  it('counts code points, not bytes: accepts 100 four-byte emoji, rejects 101', async () => {
    const hundred = '\u{1F600}'.repeat(100);
    expect(Buffer.byteLength(hundred)).toBe(400);
    await insertUser(schema.client, { name: hundred });
    await schema.expectViolation(
      INSERT_USER_NAMED,
      [uuidv7(), 'b@example.test', '\u{1F600}'.repeat(101)],
      { code: CHECK_VIOLATION, constraint: 'users_name_max_length' },
    );
    expect(await count('users')).toBe(1);
  });

  it('accepts 100 accented letters (two bytes each)', async () => {
    await insertUser(schema.client, { name: 'é'.repeat(100) });
    expect(await count('users')).toBe(1);
  });

  it('has the two checks with their ERD definitions', async () => {
    const checks = (await schema.constraints('users'))
      .filter((constraint) => constraint.contype === 'c')
      .map((constraint) => [constraint.name, constraint.definition]);
    expect(checks).toEqual([
      ['users_name_max_length', 'CHECK ((char_length(name) <= 100))'],
      ['users_name_nonblank', "CHECK ((btrim(name) <> ''::text))"],
    ]);
  });
});

describe('PasswordCredential primary key is userId (ERD §2.1, §3.1 item 1)', () => {
  it('has a primary key on user_id alone', async () => {
    const primary = (await schema.constraints('password_credentials')).filter(
      (constraint) => constraint.contype === 'p',
    );
    expect(primary).toHaveLength(1);
    expect(primary[0]).toMatchObject({ name: 'password_credentials_pkey', columns: ['user_id'] });
  });

  it('rejects a second password for one user and accepts one for another user', async () => {
    const first = await insertUser(schema.client);
    const second = await insertUser(schema.client);
    await schema.client.query(INSERT_PASSWORD, [first, 'hash-one']);
    await schema.expectViolation(INSERT_PASSWORD, [first, 'hash-two'], {
      code: UNIQUE_VIOLATION,
      constraint: 'password_credentials_pkey',
    });
    await schema.client.query(INSERT_PASSWORD, [second, 'hash-three']);
    expect(await count('password_credentials')).toBe(2);
  });

  it('defaults requires_reset to false', async () => {
    const userId = await insertUser(schema.client);
    await schema.client.query(INSERT_PASSWORD, [userId, 'hash']);
    const result = await schema.client.query<{ requires_reset: boolean }>(
      'SELECT requires_reset FROM password_credentials WHERE user_id = $1',
      [userId],
    );
    expect(result.rows[0]?.requires_reset).toBe(false);
  });

  it('rejects a password for a user that does not exist', async () => {
    await schema.expectViolation(INSERT_PASSWORD, [uuidv7(), 'hash'], {
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'password_credentials_user_id_fkey',
    });
  });
});

describe('GoogleIdentity uniques (ERD §2.1, §3.1 item 2)', () => {
  it('rejects a second identity for one user', async () => {
    const userId = await insertUser(schema.client);
    await schema.client.query(INSERT_GOOGLE, [uuidv7(), userId, 'sub-1']);
    await schema.expectViolation(INSERT_GOOGLE, [uuidv7(), userId, 'sub-2'], {
      code: UNIQUE_VIOLATION,
      constraint: 'google_identities_user_id_key',
    });
    expect(await count('google_identities')).toBe(1);
  });

  it('rejects one Google subject linked to two users', async () => {
    const first = await insertUser(schema.client);
    const second = await insertUser(schema.client);
    await schema.client.query(INSERT_GOOGLE, [uuidv7(), first, 'sub-1']);
    await schema.expectViolation(INSERT_GOOGLE, [uuidv7(), second, 'sub-1'], {
      code: UNIQUE_VIOLATION,
      constraint: 'google_identities_provider_subject_key',
    });
    expect(await count('google_identities')).toBe(1);
  });

  it('accepts different users with different subjects', async () => {
    const first = await insertUser(schema.client);
    const second = await insertUser(schema.client);
    await schema.client.query(INSERT_GOOGLE, [uuidv7(), first, 'sub-1']);
    await schema.client.query(INSERT_GOOGLE, [uuidv7(), second, 'sub-2']);
    expect(await count('google_identities')).toBe(2);
  });
});

describe('AuthToken.tokenVerifier unique (ERD §2.1, §3.1 item 3)', () => {
  it('rejects a duplicate verifier, even for another user and purpose', async () => {
    const first = await insertUser(schema.client);
    const second = await insertUser(schema.client);
    const shared = verifier();
    await schema.client.query(INSERT_TOKEN, [uuidv7(), first, 'EMAIL_VERIFICATION', shared]);
    await schema.expectViolation(INSERT_TOKEN, [uuidv7(), second, 'PASSWORD_RESET', shared], {
      code: UNIQUE_VIOLATION,
      constraint: 'auth_tokens_token_verifier_key',
    });
    expect(await count('auth_tokens')).toBe(1);
  });

  it('accepts a different verifier for the same user and purpose', async () => {
    const userId = await insertUser(schema.client);
    await schema.client.query(INSERT_TOKEN, [uuidv7(), userId, 'PASSWORD_RESET', verifier()]);
    await schema.client.query(INSERT_TOKEN, [uuidv7(), userId, 'PASSWORD_RESET', verifier()]);
    expect(await count('auth_tokens')).toBe(2);
  });
});

describe('Session.tokenVerifier unique (ERD §2.1, §3.1 item 4)', () => {
  it('rejects a duplicate verifier', async () => {
    const first = await insertUser(schema.client);
    const second = await insertUser(schema.client);
    const shared = verifier();
    await schema.client.query(INSERT_SESSION, [uuidv7(), first, shared]);
    await schema.expectViolation(INSERT_SESSION, [uuidv7(), second, shared], {
      code: UNIQUE_VIOLATION,
      constraint: 'sessions_token_verifier_key',
    });
    expect(await count('sessions')).toBe(1);
  });

  it('accepts many sessions for one user with different verifiers', async () => {
    const userId = await insertUser(schema.client);
    await schema.client.query(INSERT_SESSION, [uuidv7(), userId, verifier()]);
    await schema.client.query(INSERT_SESSION, [uuidv7(), userId, verifier()]);
    expect(await count('sessions')).toBe(2);
  });
});

describe('every foreign key to User is ON DELETE RESTRICT (ERD §5.1)', () => {
  const children = [
    ['password_credentials', 'password_credentials_user_id_fkey'],
    ['google_identities', 'google_identities_user_id_fkey'],
    ['auth_tokens', 'auth_tokens_user_id_fkey'],
    ['sessions', 'sessions_user_id_fkey'],
  ] as const;

  it.each(children)('%s: catalog shows %s as RESTRICT to users', async (table, name) => {
    const foreignKeys = (await schema.constraints(table)).filter(
      (constraint) => constraint.contype === 'f',
    );
    expect(foreignKeys).toHaveLength(1);
    expect(foreignKeys[0]).toMatchObject({
      name,
      columns: ['user_id'],
      referencesTable: 'users',
      deleteAction: 'r',
    });
  });

  it('rejects deleting a user that has a session, and keeps both rows', async () => {
    const userId = await insertUser(schema.client);
    await schema.client.query(INSERT_SESSION, [uuidv7(), userId, verifier()]);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [userId], {
      code: RESTRICT_VIOLATION,
      constraint: 'sessions_user_id_fkey',
    });
    expect(await count('users')).toBe(1);
    expect(await count('sessions')).toBe(1);
  });

  it('rejects deleting a user that has a password, a Google identity or a token', async () => {
    const withPassword = await insertUser(schema.client);
    await schema.client.query(INSERT_PASSWORD, [withPassword, 'hash']);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [withPassword], {
      code: RESTRICT_VIOLATION,
      constraint: 'password_credentials_user_id_fkey',
    });

    const withGoogle = await insertUser(schema.client);
    await schema.client.query(INSERT_GOOGLE, [uuidv7(), withGoogle, 'sub-1']);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [withGoogle], {
      code: RESTRICT_VIOLATION,
      constraint: 'google_identities_user_id_fkey',
    });

    const withToken = await insertUser(schema.client);
    await schema.client.query(INSERT_TOKEN, [uuidv7(), withToken, 'GOOGLE_LINK', verifier()]);
    await schema.expectViolation('DELETE FROM users WHERE id = $1', [withToken], {
      code: RESTRICT_VIOLATION,
      constraint: 'auth_tokens_user_id_fkey',
    });
    expect(await count('users')).toBe(3);
  });

  it('accepts deleting a user that has no dependent rows', async () => {
    const userId = await insertUser(schema.client);
    await schema.client.query('DELETE FROM users WHERE id = $1', [userId]);
    expect(await count('users')).toBe(0);
  });
});

describe('insertUser fixture', () => {
  it('returns the ID of the stored row, a lowercase UUIDv7', async () => {
    const id = await insertUser(schema.client, { email: 'fixture@example.test', name: 'Fixture' });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const row = await schema.client.query<{ email: string; name: string }>(
      'SELECT email, name FROM users WHERE id = $1',
      [id],
    );
    expect(row.rows).toEqual([{ email: 'fixture@example.test', name: 'Fixture' }]);
  });

  it('gives two users with default values different emails', async () => {
    await insertUser(schema.client);
    await insertUser(schema.client);
    expect(await count('users')).toBe(2);
  });
});
