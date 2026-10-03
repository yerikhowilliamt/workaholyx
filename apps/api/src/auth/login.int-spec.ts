// B1.8 password sign-in through real HTTP on real PostgreSQL: login and
// GET /me, the verified-email requirement (also the B1.6 "unusable until
// verified" check), the reset flag checked only after the password, one
// generic error with the dummy-hash path, a new session per sign-in with
// rotation of the presented one, the cookie attributes, the raw secret absent
// from the database and the logs, and rehashing on sign-in.
import { createHash } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import { TUNING_VALUES_V1, type TuningValues } from '../config/tuning-values.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { Argon2PasswordHasher } from '../identity/argon2-password-hasher.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { deriveTokenWith } from '../identity/token-derivation.js';
import { at } from '../testing/present.js';
import { testTokenKeys } from '../testing/environment.js';
import {
  type AuthTestApp,
  call,
  createPasswordAccount,
  identityCounts,
  signIn,
  startAuthApp,
  TEST_PASSWORD,
} from '../testing/http/auth-test-app.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createUser } from '../testing/integration/identity-factories.js';
import { SESSION_COOKIE_NAME } from './session-cookie.js';

/** Records every call, then delegates to the real Argon2id hasher. */
class RecordingHasher extends PasswordHasher {
  readonly hashed: string[] = [];
  readonly verified: { encodedHash: string; result: boolean }[] = [];
  private readonly real = new Argon2PasswordHasher(TUNING_VALUES_V1);

  async hash(password: string): Promise<string> {
    const encoded = await this.real.hash(password);
    this.hashed.push(encoded);
    return encoded;
  }

  async verify(password: string, encodedHash: string): Promise<boolean> {
    const result = await this.real.verify(password, encodedHash);
    this.verified.push({ encodedHash, result });
    return result;
  }

  needsRehash(encodedHash: string): boolean {
    return this.real.needsRehash(encodedHash);
  }
}

const hasher = new RecordingHasher();
let db: PrismaClient;
let auth: AuthTestApp;

beforeAll(async () => {
  db = createWorkerClient();
  auth = await startAuthApp({
    customize: (builder) => builder.overrideProvider(PasswordHasher).useValue(hasher),
  });
});

afterEach(() => {
  auth.capture.clear();
  auth.publisher.clear();
  hasher.verified.length = 0;
});

afterAll(async () => {
  await auth.close();
  await db.$disconnect();
});

function login(email: string, password: string, cookie?: string) {
  return call(auth.baseUrl, 'POST', '/auth/login', {
    body: { email, password },
    ...(cookie === undefined ? {} : { cookie }),
  });
}

function me(cookie?: string) {
  return call(auth.baseUrl, 'GET', '/me', cookie === undefined ? {} : { cookie });
}

/** The error body without its request ID, to compare two answers. */
function withoutRequestId(body: unknown): unknown {
  return { ...(body as object), requestId: '' };
}

async function sessionRows(): Promise<
  { id: string; user_id: string; token_verifier: Uint8Array; revoked: boolean }[]
> {
  return db.$queryRaw`
    SELECT id::text, user_id::text, token_verifier, revoked_at IS NOT NULL AS revoked
    FROM sessions ORDER BY id`;
}

describe('POST /auth/login and GET /me', () => {
  it('signs in with the right password and GET /me returns the user ID, name and email', async () => {
    const account = await createPasswordAccount(db, hasher, {
      email: 'grace@example.test',
      name: 'Grace Hopper',
    });

    const response = await login('  GRACE@example.test ', TEST_PASSWORD);
    expect(response.status).toBe(200);
    // B1.9 adds the session's CSRF token to both bodies (csrf.int-spec.ts checks its value).
    const user = {
      userId: account.userId,
      name: 'Grace Hopper',
      email: 'grace@example.test',
      csrfToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    };
    expect(response.body).toEqual(user);
    expect(response.headers.get('cache-control')).toBe('no-store');

    const cookie = response.sessionCookie;
    expect(cookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const fromMe = await me(cookie);
    expect(fromMe.status).toBe(200);
    expect(fromMe.body).toEqual(user);
    expect(fromMe.headers.get('cache-control')).toBe('no-store');
  });

  it('sets the session cookie Secure, HttpOnly, SameSite=Lax, Path=/ with the 30-day absolute expiry', async () => {
    const account = await createPasswordAccount(db, hasher);
    const response = await login(account.email, TEST_PASSWORD);
    const attributes = (response.setCookie ?? '').split(';').map((part) => part.trim());
    expect(attributes[0]?.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);
    expect(SESSION_COOKIE_NAME.startsWith('__Host-')).toBe(true);
    expect(attributes).toEqual(
      expect.arrayContaining(['Max-Age=2592000', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']),
    );
    expect(attributes.some((part) => part.toLowerCase().startsWith('domain='))).toBe(false);
  });

  it('refuses an unverified account until its email is verified (B1.6: unusable until verified)', async () => {
    const registered = await call(auth.baseUrl, 'POST', '/auth/register', {
      body: { name: 'New User', email: 'new@example.test', password: TEST_PASSWORD },
    });
    expect(registered.status).toBe(202);

    const refused = await login('new@example.test', TEST_PASSWORD);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'EMAIL_NOT_VERIFIED' });
    expect(refused.sessionCookie).toBeUndefined();
    expect(await identityCounts(db)).toMatchObject({ sessions: 0 });
    expect((await me()).status).toBe(401);

    const tokens = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM auth_tokens`;
    const token = deriveTokenWith(testTokenKeys(), 1, 'EMAIL_VERIFICATION', at(tokens).id);
    expect(
      (await call(auth.baseUrl, 'POST', '/auth/verify-email', { body: { token } })).status,
    ).toBe(200);

    const accepted = await login('new@example.test', TEST_PASSWORD);
    expect(accepted.status).toBe(200);
    expect((await me(accepted.sessionCookie)).status).toBe(200);
  });

  it('checks the password before the verification and reset flags', async () => {
    const unverified = await createPasswordAccount(db, hasher, { verified: false });
    const needsReset = await createPasswordAccount(db, hasher, { requiresReset: true });
    const wrong = 'a wrong password, also fake';

    for (const account of [unverified, needsReset]) {
      const response = await login(account.email, wrong);
      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }

    const reset = await login(needsReset.email, TEST_PASSWORD);
    expect(reset.status).toBe(403);
    expect(reset.body).toMatchObject({ code: 'PASSWORD_RESET_REQUIRED' });
    expect(reset.sessionCookie).toBeUndefined();
    expect(await identityCounts(db)).toMatchObject({ sessions: 0 });
  });

  it('answers an unknown email, a Google-only account and a wrong password alike, verifying a dummy hash when there is no password', async () => {
    const dummyHash = hasher.hashed[0];
    expect(dummyHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
    const account = await createPasswordAccount(db, hasher);
    const googleOnly = await createUser(db, { emailVerifiedAt: new Date() });
    hasher.verified.length = 0;

    const wrongPassword = await login(account.email, 'a wrong password, also fake');
    expect(hasher.verified).toHaveLength(1);
    expect(at(hasher.verified).encodedHash).not.toBe(dummyHash);

    for (const email of ['nobody@example.test', googleOnly.email]) {
      hasher.verified.length = 0;
      const response = await login(email, TEST_PASSWORD);
      expect(response.status).toBe(401);
      expect(withoutRequestId(response.body)).toEqual(withoutRequestId(wrongPassword.body));
      // The dummy-hash path ran: one Argon2id verification against the dummy hash.
      expect(hasher.verified).toEqual([{ encodedHash: dummyHash, result: false }]);
    }
    expect(wrongPassword.body).toMatchObject({
      code: 'INVALID_CREDENTIALS',
      message: 'The email address or password is incorrect.',
    });
    expect(await identityCounts(db)).toMatchObject({ sessions: 0 });
  });

  it('creates a new, distinct session for every sign-in', async () => {
    const account = await createPasswordAccount(db, hasher);
    const first = await signIn(auth.baseUrl, account);
    const second = await signIn(auth.baseUrl, account);

    expect(first).not.toBe(second);
    const rows = await sessionRows();
    expect(rows).toHaveLength(2);
    expect(at(rows).id).not.toBe(at(rows, 1).id);
    expect(
      Buffer.from(at(rows).token_verifier).equals(Buffer.from(at(rows, 1).token_verifier)),
    ).toBe(false);
    expect(rows.every((row) => row.user_id === account.userId && !row.revoked)).toBe(true);
    expect((await me(first)).status).toBe(200);
    expect((await me(second)).status).toBe(200);
  });

  it('replaces the session the browser already had: the old one is revoked and published after commit', async () => {
    const account = await createPasswordAccount(db, hasher);
    const old = await signIn(auth.baseUrl, account);
    const oldRow = at(await sessionRows());

    const response = await login(account.email, TEST_PASSWORD, old);
    expect(response.status).toBe(200);
    expect(response.sessionCookie).not.toBe(old);

    expect((await me(old)).status).toBe(401);
    expect((await me(response.sessionCookie)).status).toBe(200);
    const rows = await sessionRows();
    expect(rows.find((row) => row.id === oldRow.id)?.revoked).toBe(true);
    expect(auth.publisher.events).toEqual([
      expect.objectContaining({
        type: 'SESSION_REVOKED',
        userId: account.userId,
        sessionIds: [oldRow.id],
      }),
    ]);
  });

  it('stores only SHA-256 of the cookie secret: the raw secret is in no table and no log line', async () => {
    const account = await createPasswordAccount(db, hasher);
    const secret = await signIn(auth.baseUrl, account);
    expect((await me(secret)).status).toBe(200);
    await auth.capture.waitFor((entry) => entry.res !== undefined);

    const bytes = Buffer.from(secret, 'base64url');
    expect(bytes).toHaveLength(32);
    const forms = [secret, bytes.toString('hex'), bytes.toString('base64')];

    const tables = await db.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
    expect(tables.map((t) => t.tablename)).toEqual(expect.arrayContaining(['sessions', 'users']));
    for (const { tablename } of tables) {
      const rows = await db.$queryRawUnsafe<{ row: string }[]>(
        `SELECT row_to_json(t)::text AS row FROM "${tablename}" t`,
      );
      for (const { row } of rows) for (const form of forms) expect(row).not.toContain(form);
    }
    const session = at(await sessionRows());
    const expected = createHash('sha256').update(bytes).digest();
    expect(Buffer.from(session.token_verifier).equals(expected)).toBe(true);

    const logs = auth.capture.raw();
    expect(logs.length).toBeGreaterThan(0);
    for (const form of [...forms, TEST_PASSWORD]) expect(logs).not.toContain(form);
  });

  it('rehashes a password stored with other parameters at sign-in', async () => {
    const weaker: TuningValues = {
      ...TUNING_VALUES_V1,
      passwordHashing: { ...TUNING_VALUES_V1.passwordHashing, timeCost: 2 },
    };
    const oldHash = await new Argon2PasswordHasher(weaker).hash(TEST_PASSWORD);
    expect(oldHash).toMatch(/m=19456,t=2,p=1/);
    const account = await createPasswordAccount(db, hasher, { passwordHash: oldHash });

    expect((await login(account.email, TEST_PASSWORD)).status).toBe(200);

    const rows = await db.$queryRaw<{ password_hash: string }[]>`
      SELECT password_hash FROM password_credentials WHERE user_id = ${account.userId}::uuid`;
    expect(at(rows).password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
    expect((await login(account.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('rejects a malformed login body with VALIDATION_FAILED, never INVALID_CREDENTIALS', async () => {
    for (const body of [
      {},
      { email: 'x@example.test' },
      { email: 'x@example.test', password: '' },
    ]) {
      const response = await call(auth.baseUrl, 'POST', '/auth/login', { body });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
  });
});
