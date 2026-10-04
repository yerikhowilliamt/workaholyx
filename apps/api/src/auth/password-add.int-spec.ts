// B1.13 adding a password on real PostgreSQL (System Design §9.2): a
// Google-first user adds a password and then signs in with either method into
// the same account (PRD AC-31); an account with a password is refused; the
// registration bounds apply; two concurrent adds leave one credential (barrier,
// waiting proven from pg_stat_activity and pg_locks, committed state
// inspected); PASSWORD_CHANGED is published only after commit.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { ApiError } from '../http/api-error.js';
import { GoogleIdTokenVerifier } from '../identity/google-id-token-verifier.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { Barrier } from '../testing/barrier.js';
import {
  type AuthTestApp,
  call,
  createPasswordAccount,
  type HttpResult,
  signIn,
  startAuthApp,
  TEST_PASSWORD,
} from '../testing/http/auth-test-app.js';
import { FakeGoogleIdTokenVerifier } from '../testing/identity/fake-google-id-token-verifier.js';
import { createWorkerClient } from '../testing/integration/database.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { present } from '../testing/present.js';
import { PasswordAddService } from './password-add.service.js';
import type { SessionContext } from './session.service.js';

/** Passwords to add: 15+ code points, obviously fake. */
const ADDED_PASSWORD = 'added fake password for google';
const OTHER_PASSWORD = 'other fake password in the race';

let db: PrismaClient;
let observer: PrismaClient;
let auth: AuthTestApp;
let hasher: PasswordHasher;
let google: FakeGoogleIdTokenVerifier;
let subjectCounter = 0;

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  google = new FakeGoogleIdTokenVerifier();
  auth = await startAuthApp({
    customize: (builder) => builder.overrideProvider(GoogleIdTokenVerifier).useValue(google),
  });
  hasher = auth.app.get(PasswordHasher);
});

afterEach(() => {
  auth.capture.clear();
  auth.publisher.clear();
});

afterAll(async () => {
  await auth.close();
  await db.$disconnect();
  await observer.$disconnect();
});

interface GoogleAccount {
  readonly userId: string;
  readonly email: string;
  readonly subject: string;
  readonly cookie: string;
}

/** A Google-first account, created and signed in through `POST /auth/google`. */
async function googleFirstAccount(email: string, emailVerified = true): Promise<GoogleAccount> {
  subjectCounter += 1;
  const subject = `fake-google-subject-add-${String(process.pid)}-${String(subjectCounter)}`;
  const response = await call(auth.baseUrl, 'POST', '/auth/google', {
    body: { idToken: google.issue({ subject, email, emailVerified }) },
  });
  if (response.status !== 200) throw new Error(`Google sign-in failed: ${String(response.status)}`);
  const { userId } = response.body as { userId: string };
  return { userId, email, subject, cookie: present(response.sessionCookie) };
}

function addPassword(cookie: string | undefined, password: string): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/account/password', {
    body: { password },
    ...(cookie === undefined ? {} : { cookie }),
  });
}

async function storedHash(userId: string): Promise<string | undefined> {
  const rows = await observer.$queryRaw<{ password_hash: string }[]>`
    SELECT password_hash FROM password_credentials WHERE user_id = ${userId}::uuid`;
  return rows[0]?.password_hash;
}

async function liveSession(userId: string): Promise<SessionContext> {
  const rows = await observer.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM sessions WHERE user_id = ${userId}::uuid AND revoked_at IS NULL`;
  return { sessionId: present(rows[0], 'a live session').id, userId };
}

describe('POST /account/password', () => {
  it('lets a Google-first user add a password, then sign in with either method into the same account', async () => {
    const account = await googleFirstAccount('google.first@gmail.com');
    auth.publisher.clear();

    const added = await addPassword(account.cookie, ADDED_PASSWORD);
    expect(added.status).toBe(200);
    expect(added.body).toEqual({ status: 'added' });
    expect(added.headers.get('cache-control')).toBe('no-store');
    expect(added.sessionCookie).toBeUndefined();
    // The session is kept, and nothing but PASSWORD_CHANGED is published.
    expect((await call(auth.baseUrl, 'GET', '/me', { cookie: account.cookie })).status).toBe(200);
    expect(auth.publisher.events).toEqual([
      { type: 'PASSWORD_CHANGED', userId: account.userId, occurredAt: expect.any(Date) },
    ]);
    expect(await hasher.verify(ADDED_PASSWORD, present(await storedHash(account.userId)))).toBe(
      true,
    );

    const byPassword = await call(auth.baseUrl, 'POST', '/auth/login', {
      body: { email: account.email, password: ADDED_PASSWORD },
    });
    expect(byPassword.status).toBe(200);
    expect(byPassword.body).toMatchObject({ userId: account.userId });
    const byGoogle = await call(auth.baseUrl, 'POST', '/auth/google', {
      body: { idToken: google.issue({ subject: account.subject, email: account.email }) },
    });
    expect(byGoogle.status).toBe(200);
    expect(byGoogle.body).toMatchObject({ userId: account.userId });
  });

  it('refuses an account that already has a password, pointing at the change route, and changes nothing', async () => {
    const account = await createPasswordAccount(db, hasher);
    const cookie = await signIn(auth.baseUrl, account);
    const hashBefore = await storedHash(account.userId);
    auth.publisher.clear();

    const refused = await addPassword(cookie, ADDED_PASSWORD);

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'PASSWORD_ALREADY_SET',
      message: 'This account already has a password. Use the password change instead.',
    });
    expect(await storedHash(account.userId)).toBe(hashBefore);
    expect(auth.publisher.attempts).toBe(0);
    expect(
      (
        await call(auth.baseUrl, 'POST', '/auth/login', {
          body: { email: account.email, password: TEST_PASSWORD },
        })
      ).status,
    ).toBe(200);
  });

  it('applies the registration bounds (15–128 code points) and writes nothing outside them', async () => {
    const account = await googleFirstAccount('bounds@gmail.com');
    for (const password of ['x'.repeat(14), 'x'.repeat(129)]) {
      const response = await addPassword(account.cookie, password);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(response.text).not.toContain(password);
    }
    expect(await storedHash(account.userId)).toBeUndefined();
    expect((await addPassword(account.cookie, 'x'.repeat(15))).status).toBe(200);
  });

  it('requires a session and its CSRF token', async () => {
    const account = await googleFirstAccount('guarded@gmail.com');
    expect((await addPassword(undefined, ADDED_PASSWORD)).status).toBe(401);
    const noToken = await call(auth.baseUrl, 'POST', '/account/password', {
      body: { password: ADDED_PASSWORD },
      cookie: account.cookie,
      csrfToken: null,
    });
    expect(noToken.status).toBe(403);
    expect(noToken.body).toMatchObject({ code: 'CSRF_TOKEN_INVALID' });
    expect(await storedHash(account.userId)).toBeUndefined();
  });

  it('lets an account whose address is not verified add a password, but password sign-in waits for the verification', async () => {
    const account = await googleFirstAccount('unverified@example.test', false);
    expect((await addPassword(account.cookie, ADDED_PASSWORD)).status).toBe(200);
    const login = await call(auth.baseUrl, 'POST', '/auth/login', {
      body: { email: account.email, password: ADDED_PASSWORD },
    });
    expect(login.status).toBe(403);
    expect(login.body).toMatchObject({ code: 'EMAIL_NOT_VERIFIED' });
  });

  it('publishes only after commit, nothing on rollback, and rolls back for a session signed out meanwhile', async () => {
    const account = await googleFirstAccount('rollback@gmail.com');
    const session = await liveSession(account.userId);
    const service = auth.app.get(PasswordAddService);
    auth.publisher.clear();

    await expect(
      service.add(
        session,
        { password: ADDED_PASSWORD },
        {
          hooks: {
            beforeCommit: () => {
              throw new Error('injected failure before commit');
            },
          },
        },
      ),
    ).rejects.toThrow('injected failure before commit');
    expect(auth.publisher.attempts).toBe(0);
    expect(await storedHash(account.userId)).toBeUndefined();

    expect(
      (await call(auth.baseUrl, 'POST', '/auth/logout', { cookie: account.cookie })).status,
    ).toBe(204);
    auth.publisher.clear();
    const outcome = await service
      .add(session, { password: ADDED_PASSWORD })
      .catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(ApiError);
    expect((outcome as ApiError).code).toBe('UNAUTHENTICATED');
    expect(await storedHash(account.userId)).toBeUndefined();
    expect(auth.publisher.attempts).toBe(0);
  });

  it('leaves exactly one credential when two adds race', async () => {
    const account = await googleFirstAccount('race.add@gmail.com');
    const session = await liveSession(account.userId);
    const service = auth.app.get(PasswordAddService);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let outcomeB: unknown;
    auth.publisher.clear();
    try {
      // A inserts the credential and pauses before COMMIT.
      const a = barrier.track(
        service.add(
          session,
          { password: ADDED_PASSWORD },
          {
            hooks: {
              beforeCommit: async (tx) => {
                holder.resolve(await backendPid(tx.db));
                await barrier.arrive('A:before-commit');
              },
            },
          },
        ),
      );
      await barrier.reached('A:before-commit');
      const holderPid = await holder.promise;

      const b = service.add(session, { password: OTHER_PASSWORD }).then(
        () => 'added',
        (error: unknown) => error,
      );
      // B waits on A's uncommitted insert (pg_stat_activity + an ungranted pg_locks row).
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);
      expect(await storedHash(account.userId)).toBeUndefined();
      expect(auth.publisher.attempts).toBe(0);

      barrier.release('A:before-commit');
      await a;
      outcomeB = await b;
    } finally {
      barrier.releaseAll();
    }

    expect(outcomeB).toBeInstanceOf(ApiError);
    expect((outcomeB as ApiError).code).toBe('PASSWORD_ALREADY_SET');
    const hash = present(await storedHash(account.userId));
    expect(await hasher.verify(ADDED_PASSWORD, hash)).toBe(true);
    expect(await hasher.verify(OTHER_PASSWORD, hash)).toBe(false);
    expect(auth.publisher.events.filter((event) => event.type === 'PASSWORD_CHANGED')).toHaveLength(
      1,
    );
  });
});
