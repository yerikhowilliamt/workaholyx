// B1.11 password change on real PostgreSQL (System Design §9.2): the other
// sessions are revoked and the current one is replaced by a new identifier and
// secret; the sign-in rules (B1.8) apply to the current password; events are
// published only after commit. The coordination with sign-in is proven in
// both orders with the barrier (waiting shown from pg_stat_activity and
// pg_locks, committed state inspected): a sign-in that overlaps a change either
// finishes first and has its session revoked, or waits and fails.
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { ApiError } from '../http/api-error.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { Barrier } from '../testing/barrier.js';
import {
  type AuthTestApp,
  call,
  type CallOptions,
  createPasswordAccount,
  type HttpResult,
  knownCsrfToken,
  signIn,
  startAuthApp,
  TEST_PASSWORD,
  type TestAccount,
} from '../testing/http/auth-test-app.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createSession, createUser } from '../testing/integration/identity-factories.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { at, present } from '../testing/present.js';
import { DummyPasswordHash } from './dummy-password-hash.js';
import { LoginService } from './login.service.js';
import { PasswordChangeService } from './password-change.service.js';
import { newSessionSecret, sessionVerifierOf } from './session-cookie.js';
import type { SessionContext } from './session.service.js';

const NEW_PASSWORD = 'new fake password for the change test';

let db: PrismaClient;
let observer: PrismaClient;
let auth: AuthTestApp;
let hasher: PasswordHasher;

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  auth = await startAuthApp();
  hasher = auth.app.get(PasswordHasher);
});

afterEach(() => {
  auth.capture.clear();
  auth.publisher.clear();
  jest.restoreAllMocks();
});

afterAll(async () => {
  await auth.close();
  await db.$disconnect();
  await observer.$disconnect();
});

function change(
  cookie: string,
  currentPassword: string,
  newPassword = NEW_PASSWORD,
  options: CallOptions = {},
): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/account/password/change', {
    cookie,
    body: { currentPassword, newPassword },
    ...options,
  });
}

function me(cookie: string): Promise<HttpResult> {
  return call(auth.baseUrl, 'GET', '/me', { cookie });
}

async function liveSessionIds(userId: string): Promise<string[]> {
  const rows = await observer.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM sessions
    WHERE user_id = ${userId}::uuid AND revoked_at IS NULL ORDER BY id`;
  return rows.map((row) => row.id);
}

async function storedHash(userId: string): Promise<string> {
  const rows = await observer.$queryRaw<{ password_hash: string }[]>`
    SELECT password_hash FROM password_credentials WHERE user_id = ${userId}::uuid`;
  return at(rows).password_hash;
}

/** A session row for `userId` with a known cookie secret, without signing in. */
async function sessionFor(userId: string): Promise<{ cookie: string; context: SessionContext }> {
  const cookie = newSessionSecret();
  const verifier = sessionVerifierOf(cookie);
  if (verifier === undefined) throw new Error('malformed secret');
  const row = await createSession(db, { userId, tokenVerifier: new Uint8Array(verifier) });
  return { cookie, context: { sessionId: row.id, userId } };
}

describe('POST /account/password/change', () => {
  it('revokes the other sessions and keeps this browser signed in under a new identifier', async () => {
    const account = await createPasswordAccount(db, hasher);
    const others = [await signIn(auth.baseUrl, account), await signIn(auth.baseUrl, account)];
    const current = await signIn(auth.baseUrl, account);
    const oldToken = knownCsrfToken(current);
    const before = await liveSessionIds(account.userId);
    expect(before).toHaveLength(3);
    auth.publisher.clear();

    const response = await change(current, TEST_PASSWORD);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const newCookie = response.sessionCookie ?? '';
    expect(newCookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newCookie).not.toBe(current);
    expect(response.body).toEqual({
      userId: account.userId,
      name: account.name,
      email: account.email,
      csrfToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect((response.body as { csrfToken: string }).csrfToken).not.toBe(oldToken);

    // The current browser works under the new cookie, and only there.
    expect((await me(newCookie)).status).toBe(200);
    for (const cookie of [current, ...others]) expect((await me(cookie)).status).toBe(401);
    const after = await liveSessionIds(account.userId);
    expect(after).toHaveLength(1);
    expect(before).not.toContain(at(after));
    // The new session's CSRF token works for the next state-changing request.
    expect((await call(auth.baseUrl, 'POST', '/auth/logout', { cookie: newCookie })).status).toBe(
      204,
    );

    expect(await signInStatus(account, TEST_PASSWORD)).toBe(401);
    expect(await signInStatus(account, NEW_PASSWORD)).toBe(200);
    expect(auth.publisher.events.slice(0, 2)).toEqual([
      {
        type: 'SESSION_REVOKED',
        userId: account.userId,
        sessionIds: before,
        occurredAt: expect.any(Date),
      },
      { type: 'PASSWORD_CHANGED', userId: account.userId, occurredAt: expect.any(Date) },
    ]);
  });

  it('refuses a wrong current password with the sign-in error and changes nothing', async () => {
    const account = await createPasswordAccount(db, hasher);
    const other = await signIn(auth.baseUrl, account);
    const current = await signIn(auth.baseUrl, account);
    const hashBefore = await storedHash(account.userId);
    auth.publisher.clear();

    const response = await change(current, 'wrong fake password, long enough');
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'INVALID_CREDENTIALS', details: [] });
    expect(response.sessionCookie).toBeUndefined();
    expect(await storedHash(account.userId)).toBe(hashBefore);
    expect((await me(other)).status).toBe(200);
    expect((await me(current)).status).toBe(200);
    expect(auth.publisher.attempts).toBe(0);
  });

  it('answers an account without a password like a wrong password, after verifying the dummy hash', async () => {
    const user = await createUser(db, { emailVerifiedAt: new Date() }); // Google-only: no credential
    const { cookie } = await sessionFor(user.id);
    expect((await me(cookie)).status).toBe(200); // learns the CSRF token
    const dummy = jest.spyOn(auth.app.get(DummyPasswordHash), 'verify');

    const response = await change(cookie, 'any fake password at all');
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(dummy).toHaveBeenCalledTimes(1);
    const credentials = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM password_credentials WHERE user_id = ${user.id}::uuid`;
    expect(at(credentials).n).toBe(0); // adding a password is B1.13, not this route
  });

  it('refuses the old password of a credential marked for reset', async () => {
    const account = await createPasswordAccount(db, hasher);
    const current = await signIn(auth.baseUrl, account);
    await db.$executeRaw`
      UPDATE password_credentials SET requires_reset = true WHERE user_id = ${account.userId}::uuid`;
    const response = await change(current, TEST_PASSWORD);
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'PASSWORD_RESET_REQUIRED' });
    expect(await hasher.verify(TEST_PASSWORD, await storedHash(account.userId))).toBe(true);
  });

  it('requires the CSRF token of the session', async () => {
    const account = await createPasswordAccount(db, hasher);
    const current = await signIn(auth.baseUrl, account);
    const response = await change(current, TEST_PASSWORD, NEW_PASSWORD, { csrfToken: null });
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'CSRF_TOKEN_INVALID' });
    expect(await hasher.verify(TEST_PASSWORD, await storedHash(account.userId))).toBe(true);
  });

  it('rolls back when the current session was signed out in the meantime', async () => {
    const account = await createPasswordAccount(db, hasher);
    const other = await sessionFor(account.userId);
    const current = await sessionFor(account.userId);
    await db.$executeRaw`
      UPDATE sessions SET revoked_at = now() WHERE id = ${current.context.sessionId}::uuid`;

    const outcome = await auth.app
      .get(PasswordChangeService)
      .change(current.context, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD })
      .catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(ApiError);
    expect((outcome as ApiError).code).toBe('UNAUTHENTICATED');
    expect(await hasher.verify(TEST_PASSWORD, await storedHash(account.userId))).toBe(true);
    expect(await liveSessionIds(account.userId)).toEqual([other.context.sessionId]);
    expect(auth.publisher.attempts).toBe(0);
  });

  it('publishes only after commit, and nothing when the transaction rolls back', async () => {
    const account = await createPasswordAccount(db, hasher);
    const current = await sessionFor(account.userId);
    const service = auth.app.get(PasswordChangeService);
    const input = { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD };

    await expect(
      service.change(current.context, input, {
        hooks: {
          beforeCommit: () => {
            throw new Error('injected failure before commit');
          },
        },
      }),
    ).rejects.toThrow('injected failure before commit');
    expect(auth.publisher.attempts).toBe(0);
    expect(await liveSessionIds(account.userId)).toEqual([current.context.sessionId]);

    const barrier = new Barrier();
    try {
      const done = barrier.track(
        service.change(current.context, input, {
          hooks: barrier.hooks({ beforeCommit: 'change:before-commit' }),
        }),
      );
      await barrier.reached('change:before-commit');
      expect(auth.publisher.attempts).toBe(0);
      barrier.release('change:before-commit');
      await done;
    } finally {
      barrier.releaseAll();
    }
    expect(auth.publisher.events.map((event) => event.type)).toEqual([
      'SESSION_REVOKED',
      'PASSWORD_CHANGED',
    ]);
  });
});

describe('a sign-in that overlaps a password change', () => {
  it('revokes the session of a sign-in that committed first: the change waits for it', async () => {
    const account = await createPasswordAccount(db, hasher);
    const current = await sessionFor(account.userId);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let signedIn: { sessionId: string } | undefined;
    try {
      // The sign-in holds the credential FOR SHARE, its session not yet committed.
      const login = barrier.track(
        auth.app
          .get(LoginService)
          .login({ email: account.email, password: TEST_PASSWORD }, undefined, {
            hooks: {
              beforeCommit: async (tx) => {
                holder.resolve(await backendPid(tx.db));
                await barrier.arrive('login:before-commit');
              },
            },
          }),
      );
      await barrier.reached('login:before-commit');
      const holderPid = await holder.promise;

      const changed = auth.app
        .get(PasswordChangeService)
        .change(current.context, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD });
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);
      expect(await liveSessionIds(account.userId)).toEqual([current.context.sessionId]);

      barrier.release('login:before-commit');
      signedIn = await login;
      await changed;
    } finally {
      barrier.releaseAll();
    }
    // The change saw the committed sign-in and revoked its session too.
    const signedInId = present(signedIn, 'the sign-in result').sessionId;
    const live = await liveSessionIds(account.userId);
    expect(live).toHaveLength(1);
    expect(live).not.toContain(signedInId);
    expect(live).not.toContain(current.context.sessionId);
    const revoked = auth.publisher.events.find((event) => event.type === 'SESSION_REVOKED');
    expect(revoked).toMatchObject({
      sessionIds: [current.context.sessionId, signedInId].sort(),
    });
  });

  it('refuses a sign-in with the old password that waited for the change to commit', async () => {
    const account = await createPasswordAccount(db, hasher);
    const current = await sessionFor(account.userId);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let loginOutcome: unknown;
    try {
      // The change holds the credential FOR UPDATE, the new hash not yet committed.
      const changed = barrier.track(
        auth.app.get(PasswordChangeService).change(
          current.context,
          { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD },
          {
            hooks: {
              beforeCommit: async (tx) => {
                holder.resolve(await backendPid(tx.db));
                await barrier.arrive('change:before-commit');
              },
            },
          },
        ),
      );
      await barrier.reached('change:before-commit');
      const holderPid = await holder.promise;

      // The old password still verifies against the committed hash; the sign-in then waits.
      const login = auth.app
        .get(LoginService)
        .login({ email: account.email, password: TEST_PASSWORD }, undefined)
        .catch((error: unknown) => error);
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);

      barrier.release('change:before-commit');
      await changed;
      loginOutcome = await login;
    } finally {
      barrier.releaseAll();
    }
    expect(loginOutcome).toBeInstanceOf(ApiError);
    expect((loginOutcome as ApiError).code).toBe('INVALID_CREDENTIALS');
    // Only the change's own new session exists.
    expect(await liveSessionIds(account.userId)).toHaveLength(1);
    expect(await hasher.verify(NEW_PASSWORD, await storedHash(account.userId))).toBe(true);
  });
});

async function signInStatus(account: TestAccount, password: string): Promise<number> {
  const response = await call(auth.baseUrl, 'POST', '/auth/login', {
    body: { email: account.email, password },
  });
  return response.status;
}
