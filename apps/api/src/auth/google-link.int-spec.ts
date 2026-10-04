// B1.13 explicit Google linking on real PostgreSQL (System Design §9.2), with
// the fake ID-token verifier: `start` issues a 10-minute GOOGLE_LINK token
// (stored as a verifier, never emailed) and its nonce; `complete` consumes it
// for the same user, links the subject and rotates the session, after which
// both sign-in methods reach the same account (PRD AC-31). Refused: linking
// without a session (a matching email alone never links), another user's
// token, an expired or used token, an ID token not bound to the flow, a
// subject linked to another account, a second link. Two users completing a
// link with one subject at once leave one winner (barrier, waiting proven
// from pg_stat_activity and pg_locks, committed state inspected). Tokens are
// aged by writing timestamps.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { ApiError } from '../http/api-error.js';
import { GoogleIdTokenVerifier } from '../identity/google-id-token-verifier.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { deriveTokenWith, verifierOf } from '../identity/token-derivation.js';
import { Barrier } from '../testing/barrier.js';
import { testTokenKeys } from '../testing/environment.js';
import {
  type AuthTestApp,
  call,
  type CallOptions,
  createPasswordAccount,
  type HttpResult,
  identityCounts,
  knownCsrfToken,
  signIn,
  startAuthApp,
  TEST_PASSWORD,
  type TestAccount,
} from '../testing/http/auth-test-app.js';
import { FakeGoogleIdTokenVerifier } from '../testing/identity/fake-google-id-token-verifier.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createAuthToken } from '../testing/integration/identity-factories.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { present } from '../testing/present.js';
import { GoogleLinkService, linkNonceFor } from './google-link.service.js';
import type { SessionContext } from './session.service.js';

const LINK_STATE_MS = 10 * 60 * 1000;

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

function newSubject(): string {
  subjectCounter += 1;
  return `fake-google-subject-link-${String(process.pid)}-${String(subjectCounter)}`;
}

interface SignedInAccount extends TestAccount {
  readonly cookie: string;
}

/** A verified password account, signed in. */
async function passwordUser(email?: string): Promise<SignedInAccount> {
  const account = await createPasswordAccount(db, hasher, email === undefined ? {} : { email });
  return { ...account, cookie: await signIn(auth.baseUrl, account) };
}

interface Started {
  readonly linkToken: string;
  readonly nonce: string;
  readonly expiresAt: string;
}

async function startLink(cookie: string): Promise<Started> {
  const response = await call(auth.baseUrl, 'POST', '/account/google-link/start', { cookie });
  if (response.status !== 200) throw new Error(`start failed: ${String(response.status)}`);
  return response.body as Started;
}

/** An ID token for `subject` from a Google sign-in started with the link token's nonce. */
function boundIdToken(
  linkToken: string,
  subject: string,
  email = 'linked.google@gmail.com',
): string {
  return google.issue({ subject, email, nonce: linkNonceFor(linkToken) });
}

function completeLink(
  cookie: string | undefined,
  body: { linkToken: string; idToken: string },
  options: CallOptions = {},
): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/account/google-link/complete', {
    ...options,
    body,
    ...(cookie === undefined ? {} : { cookie }),
  });
}

async function linkRows(): Promise<{ id: string; user_id: string; provider_subject: string }[]> {
  return observer.$queryRaw`
    SELECT id::text AS id, user_id::text AS user_id, provider_subject FROM google_identities
    ORDER BY provider_subject`;
}

async function linkTokens(userId: string) {
  return observer.$queryRaw<
    {
      id: string;
      key_version: number;
      lifetime_ms: number;
      verifier: Buffer;
      expires_at: Date;
      consumed: boolean;
    }[]
  >`
    SELECT id::text AS id, token_key_version AS key_version, token_verifier AS verifier,
           (extract(epoch FROM expires_at - created_at) * 1000)::int AS lifetime_ms,
           expires_at, consumed_at IS NOT NULL AS consumed
    FROM auth_tokens WHERE user_id = ${userId}::uuid AND purpose = 'GOOGLE_LINK'
    ORDER BY created_at, id`;
}

async function liveSession(userId: string): Promise<SessionContext> {
  const rows = await observer.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM sessions WHERE user_id = ${userId}::uuid AND revoked_at IS NULL`;
  return { sessionId: present(rows[0], 'a live session').id, userId };
}

function expectError(response: HttpResult, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(response.body).toMatchObject({ code, details: [] });
  expect(response.sessionCookie).toBeUndefined();
}

async function stillSignedIn(cookie: string): Promise<boolean> {
  return (await call(auth.baseUrl, 'GET', '/me', { cookie })).status === 200;
}

describe('POST /account/google-link/start', () => {
  it('returns a single-use link token for 10 minutes and its nonce, stored as a verifier and never emailed', async () => {
    const user = await passwordUser();
    const response = await call(auth.baseUrl, 'POST', '/account/google-link/start', {
      cookie: user.cookie,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const started = response.body as Started;
    expect(started.nonce).toBe(linkNonceFor(started.linkToken));
    const [row, ...others] = await linkTokens(user.userId);
    expect(others).toEqual([]);
    const token = present(row);
    expect(token.lifetime_ms).toBe(LINK_STATE_MS);
    expect(token.key_version).toBe(1);
    expect(token.consumed).toBe(false);
    expect(new Date(started.expiresAt).getTime()).toBe(token.expires_at.getTime());
    expect(Buffer.from(token.verifier).equals(verifierOf(started.linkToken))).toBe(true);
    expect(
      Buffer.from(token.verifier).equals(
        verifierOf(deriveTokenWith(testTokenKeys(), 1, 'GOOGLE_LINK', token.id)),
      ),
    ).toBe(true);
    expect((await identityCounts(observer)).jobs).toBe(0);
  });
});

describe('POST /account/google-link/complete', () => {
  it('links Google and rotates the session; both methods then reach the same account', async () => {
    const user = await passwordUser('pat@example.test');
    const oldSession = await liveSession(user.userId);
    const oldCsrf = knownCsrfToken(user.cookie);
    const subject = newSubject();
    const started = await startLink(user.cookie);
    auth.publisher.clear();

    // The Google address need not match the account's: only the subject is linked.
    const response = await completeLink(user.cookie, {
      linkToken: started.linkToken,
      idToken: boundIdToken(started.linkToken, subject, 'pat.personal@gmail.com'),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.body).toEqual({
      userId: user.userId,
      email: user.email,
      name: user.name,
      csrfToken: expect.any(String),
    });
    const newCookie = present(response.sessionCookie);
    expect(newCookie).not.toBe(user.cookie);
    expect((response.body as { csrfToken: string }).csrfToken).not.toBe(oldCsrf);
    expect(await stillSignedIn(user.cookie)).toBe(false);
    expect(await stillSignedIn(newCookie)).toBe(true);
    const newSession = await liveSession(user.userId);
    expect(newSession.sessionId).not.toBe(oldSession.sessionId);

    const [link, ...more] = await linkRows();
    expect(more).toEqual([]);
    expect(link).toMatchObject({ user_id: user.userId, provider_subject: subject });
    expect((await linkTokens(user.userId)).map((token) => token.consumed)).toEqual([true]);
    expect(auth.publisher.events).toEqual([
      {
        type: 'SESSION_REVOKED',
        userId: user.userId,
        sessionIds: [oldSession.sessionId],
        occurredAt: expect.any(Date),
      },
      {
        type: 'GOOGLE_LINKED',
        userId: user.userId,
        googleIdentityId: present(link).id,
        occurredAt: expect.any(Date),
      },
    ]);

    // The new CSRF token is the one the new session needs.
    const withNewToken = await call(auth.baseUrl, 'POST', '/account/google-link/start', {
      cookie: newCookie,
    });
    expectError(withNewToken, 409, 'GOOGLE_ALREADY_LINKED');

    // AC-31: Google and the password both sign in to this account.
    const byGoogle = await call(auth.baseUrl, 'POST', '/auth/google', {
      body: { idToken: google.issue({ subject, email: 'pat.personal@gmail.com' }) },
    });
    expect(byGoogle.status).toBe(200);
    expect(byGoogle.body).toMatchObject({ userId: user.userId });
    const byPassword = await call(auth.baseUrl, 'POST', '/auth/login', {
      body: { email: user.email, password: TEST_PASSWORD },
    });
    expect(byPassword.status).toBe(200);
    expect(byPassword.body).toMatchObject({ userId: user.userId });
  });

  it('cannot link with a matching email alone, without authenticated access to the account', async () => {
    const owner = await createPasswordAccount(db, hasher, { email: 'owner@gmail.com' });
    const subject = newSubject();
    const someToken = 'a-guessed-link-token-value';

    expectError(
      await call(auth.baseUrl, 'POST', '/account/google-link/start', {}),
      401,
      'UNAUTHENTICATED',
    );
    expectError(
      await completeLink(undefined, {
        linkToken: someToken,
        idToken: boundIdToken(someToken, subject, owner.email),
      }),
      401,
      'UNAUTHENTICATED',
    );
    expectError(
      await call(auth.baseUrl, 'POST', '/auth/google', {
        body: { idToken: google.issue({ subject, email: owner.email }) },
      }),
      409,
      'GOOGLE_ACCOUNT_LINK_REQUIRED',
    );
    expect(await linkRows()).toEqual([]);
  });

  it("refuses user A's link token for user B, and A can still use it", async () => {
    const alice = await passwordUser();
    const bob = await passwordUser();
    const started = await startLink(alice.cookie);
    const subject = newSubject();

    const stolen = await completeLink(bob.cookie, {
      linkToken: started.linkToken,
      idToken: boundIdToken(started.linkToken, subject),
    });

    expectError(stolen, 400, 'INVALID_TOKEN');
    expect(await stillSignedIn(bob.cookie)).toBe(true);
    expect(await linkRows()).toEqual([]);
    expect((await linkTokens(alice.userId)).map((token) => token.consumed)).toEqual([false]);
    const own = await completeLink(alice.cookie, {
      linkToken: started.linkToken,
      idToken: boundIdToken(started.linkToken, subject),
    });
    expect(own.status).toBe(200);
    expect((await linkRows()).map((row) => row.user_id)).toEqual([alice.userId]);
  });

  it('refuses a token after 10 minutes, a used one, an unknown one and one of another purpose, changing nothing', async () => {
    const user = await passwordUser();
    const expired = await startLink(user.cookie);
    // Aged by writing timestamps: issued 10 minutes ago, expiring now.
    await db.$executeRaw`
      UPDATE auth_tokens
      SET created_at = now() - interval '10 minutes', expires_at = now()
      WHERE user_id = ${user.userId}::uuid AND purpose = 'GOOGLE_LINK'`;
    const otherPurposeId = (
      await createAuthToken(db, { userId: user.userId, purpose: 'EMAIL_VERIFICATION' })
    ).id;
    const otherPurpose = deriveTokenWith(testTokenKeys(), 1, 'EMAIL_VERIFICATION', otherPurposeId);
    await db.$executeRaw`
      UPDATE auth_tokens SET token_verifier = ${verifierOf(otherPurpose)}
      WHERE id = ${otherPurposeId}::uuid`;

    for (const linkToken of [expired.linkToken, 'an-unknown-fake-link-token', otherPurpose]) {
      const response = await completeLink(user.cookie, {
        linkToken,
        idToken: boundIdToken(linkToken, newSubject()),
      });
      expectError(response, 400, 'INVALID_TOKEN');
    }
    expect(await linkRows()).toEqual([]);
    expect(await stillSignedIn(user.cookie)).toBe(true);
    expect(auth.publisher.attempts).toBe(0);

    // Used: the second completion of one token is refused.
    const fresh = await startLink(user.cookie);
    const first = await completeLink(user.cookie, {
      linkToken: fresh.linkToken,
      idToken: boundIdToken(fresh.linkToken, newSubject()),
    });
    expect(first.status).toBe(200);
    const second = await completeLink(present(first.sessionCookie), {
      linkToken: fresh.linkToken,
      idToken: boundIdToken(fresh.linkToken, newSubject()),
    });
    expectError(second, 400, 'INVALID_TOKEN');
    expect(await linkRows()).toHaveLength(1);
  });

  // The link token is the one token the API hands to the client instead of
  // emailing it, so it must not work on the routes of the emailed purposes
  // (System Design §8.1: purpose-bound).
  it('refuses the link token on the email verification and password reset routes, without consuming it', async () => {
    const user = await passwordUser();
    const started = await startLink(user.cookie);
    await db.$executeRaw`UPDATE users SET email_verified_at = NULL WHERE id = ${user.userId}::uuid`;

    const verify = await call(auth.baseUrl, 'POST', '/auth/verify-email', {
      body: { token: started.linkToken },
    });
    expectError(verify, 400, 'INVALID_TOKEN');
    const reset = await call(auth.baseUrl, 'POST', '/auth/password-reset/confirm', {
      body: { token: started.linkToken, newPassword: 'a new fake password for the reset' },
    });
    expectError(reset, 400, 'INVALID_TOKEN');

    const verified = await observer.$queryRaw<{ verified: boolean }[]>`
      SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = ${user.userId}::uuid`;
    expect(verified).toEqual([{ verified: false }]);
    expect(await linkTokens(user.userId)).toEqual([expect.objectContaining({ consumed: false })]);
    expect(await stillSignedIn(user.cookie)).toBe(true);
    // The old password still holds: sign-in gets past it to the verification check.
    const login = await call(auth.baseUrl, 'POST', '/auth/login', {
      body: { email: user.email, password: TEST_PASSWORD },
    });
    expect(login.body).toMatchObject({ code: 'EMAIL_NOT_VERIFIED' });
  });

  it('refuses an ID token that does not verify or is not bound to this linking flow, without consuming the token', async () => {
    const user = await passwordUser();
    const started = await startLink(user.cookie);
    const other = await startLink(user.cookie);
    const subject = newSubject();
    const idTokens = [
      'not-a-token-the-verifier-issued',
      google.issue({ subject, email: 'unbound@gmail.com' }), // no nonce
      boundIdToken(other.linkToken, subject), // the nonce of another link token
      google.issue({ subject, email: 'unbound@gmail.com', nonce: started.linkToken }), // the token itself
    ];
    for (const idToken of idTokens) {
      expectError(
        await completeLink(user.cookie, { linkToken: started.linkToken, idToken }),
        401,
        'GOOGLE_TOKEN_INVALID',
      );
    }
    expect((await linkTokens(user.userId)).map((token) => token.consumed)).toEqual([false, false]);
    expect(await linkRows()).toEqual([]);
    expect(await stillSignedIn(user.cookie)).toBe(true);
  });

  it('refuses a subject already linked to another account, rolling the whole completion back', async () => {
    const subject = newSubject();
    const first = await call(auth.baseUrl, 'POST', '/auth/google', {
      body: { idToken: google.issue({ subject, email: 'first.owner@gmail.com' }) },
    });
    expect(first.status).toBe(200);
    const user = await passwordUser();
    const started = await startLink(user.cookie);
    auth.publisher.clear();

    const response = await completeLink(user.cookie, {
      linkToken: started.linkToken,
      idToken: boundIdToken(started.linkToken, subject),
    });

    expectError(response, 409, 'GOOGLE_IDENTITY_TAKEN');
    expect((await linkRows()).map((row) => row.user_id)).toEqual([
      (first.body as { userId: string }).userId,
    ]);
    expect((await linkTokens(user.userId)).map((token) => token.consumed)).toEqual([false]);
    expect(await stillSignedIn(user.cookie)).toBe(true);
    expect(auth.publisher.attempts).toBe(0);
  });

  it('refuses a second Google identity for an account, at start and at completion', async () => {
    const googleFirst = await call(auth.baseUrl, 'POST', '/auth/google', {
      body: { idToken: google.issue({ subject: newSubject(), email: 'already@gmail.com' }) },
    });
    expectError(
      await call(auth.baseUrl, 'POST', '/account/google-link/start', {
        cookie: present(googleFirst.sessionCookie),
      }),
      409,
      'GOOGLE_ALREADY_LINKED',
    );

    // Two link tokens issued before the first link: the second cannot add another identity.
    const user = await passwordUser();
    const one = await startLink(user.cookie);
    const two = await startLink(user.cookie);
    const linked = await completeLink(user.cookie, {
      linkToken: one.linkToken,
      idToken: boundIdToken(one.linkToken, newSubject()),
    });
    expect(linked.status).toBe(200);
    const cookie = present(linked.sessionCookie);
    auth.publisher.clear();
    const second = await completeLink(cookie, {
      linkToken: two.linkToken,
      idToken: boundIdToken(two.linkToken, newSubject()),
    });
    expectError(second, 409, 'GOOGLE_ALREADY_LINKED');
    expect((await linkRows()).filter((row) => row.user_id === user.userId)).toHaveLength(1);
    expect((await linkTokens(user.userId)).map((token) => token.consumed)).toEqual([true, false]);
    expect(await stillSignedIn(cookie)).toBe(true);
    expect(auth.publisher.attempts).toBe(0);
  });

  it('requires an allowed origin and the CSRF token of the session', async () => {
    const user = await passwordUser();
    const started = await startLink(user.cookie);
    const body = {
      linkToken: started.linkToken,
      idToken: boundIdToken(started.linkToken, newSubject()),
    };
    expectError(
      await completeLink(user.cookie, body, { csrfToken: null }),
      403,
      'CSRF_TOKEN_INVALID',
    );
    expectError(
      await completeLink(user.cookie, body, { origin: 'https://evil.example' }),
      403,
      'ORIGIN_NOT_ALLOWED',
    );
    expectError(
      await call(auth.baseUrl, 'POST', '/account/google-link/start', {
        cookie: user.cookie,
        csrfToken: null,
      }),
      403,
      'CSRF_TOKEN_INVALID',
    );
    expect(await linkRows()).toEqual([]);
    expect((await linkTokens(user.userId)).map((token) => token.consumed)).toEqual([false]);
  });

  it('publishes nothing on rollback, and rolls back for a session signed out meanwhile', async () => {
    const user = await passwordUser();
    const session = await liveSession(user.userId);
    const service = auth.app.get(GoogleLinkService);
    const started = await startLink(user.cookie);
    const body = {
      linkToken: started.linkToken,
      idToken: boundIdToken(started.linkToken, newSubject()),
    };
    auth.publisher.clear();

    await expect(
      service.complete(session, body, {
        hooks: {
          beforeCommit: () => {
            throw new Error('injected failure before commit');
          },
        },
      }),
    ).rejects.toThrow('injected failure before commit');
    expect(auth.publisher.attempts).toBe(0);
    expect(await linkRows()).toEqual([]);
    expect(await stillSignedIn(user.cookie)).toBe(true);

    expect((await call(auth.baseUrl, 'POST', '/auth/logout', { cookie: user.cookie })).status).toBe(
      204,
    );
    auth.publisher.clear();
    const outcome = await service.complete(session, body).catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(ApiError);
    expect((outcome as ApiError).code).toBe('UNAUTHENTICATED');
    expect(await linkRows()).toEqual([]);
    expect((await linkTokens(user.userId)).map((token) => token.consumed)).toEqual([false]);
    expect(auth.publisher.attempts).toBe(0);
  });

  it('never writes the link token or the ID token to a log line, nor either to the completion response', async () => {
    const user = await passwordUser();
    const started = await startLink(user.cookie);
    const idToken = boundIdToken(started.linkToken, newSubject());
    const response = await completeLink(user.cookie, { linkToken: started.linkToken, idToken });
    expect(response.status).toBe(200);
    await auth.capture.waitFor((entry) => entry.res !== undefined);

    const logs = auth.capture.raw();
    for (const secret of [started.linkToken, started.nonce, idToken]) {
      expect(logs).not.toContain(secret);
      expect(response.text).not.toContain(secret);
    }
  });
});

describe('two users completing a link with one Google subject at once', () => {
  it('leaves exactly one winner; the other is refused and keeps its token and session', async () => {
    const alice = await passwordUser();
    const bob = await passwordUser();
    const aliceSession = await liveSession(alice.userId);
    const bobSession = await liveSession(bob.userId);
    const aliceStart = await startLink(alice.cookie);
    const bobStart = await startLink(bob.cookie);
    const subject = newSubject();
    const service = auth.app.get(GoogleLinkService);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let outcomeB: unknown;
    auth.publisher.clear();
    try {
      // A links the subject and pauses before COMMIT.
      const a = barrier.track(
        service.complete(
          aliceSession,
          {
            linkToken: aliceStart.linkToken,
            idToken: boundIdToken(aliceStart.linkToken, subject),
          },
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

      const b = service
        .complete(bobSession, {
          linkToken: bobStart.linkToken,
          idToken: boundIdToken(bobStart.linkToken, subject),
        })
        .then(
          () => 'linked',
          (error: unknown) => error,
        );
      // B waits on A's uncommitted insert of the subject (pg_stat_activity + pg_locks).
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);
      expect(await linkRows()).toEqual([]);
      expect(auth.publisher.attempts).toBe(0);

      barrier.release('A:before-commit');
      await a;
      outcomeB = await b;
    } finally {
      barrier.releaseAll();
    }

    expect(outcomeB).toBeInstanceOf(ApiError);
    expect((outcomeB as ApiError).code).toBe('GOOGLE_IDENTITY_TAKEN');
    // Committed state: one identity, Alice's; Bob's token unconsumed and his session live.
    expect(await linkRows()).toEqual([
      expect.objectContaining({ user_id: alice.userId, provider_subject: subject }),
    ]);
    expect((await linkTokens(alice.userId)).map((token) => token.consumed)).toEqual([true]);
    expect((await linkTokens(bob.userId)).map((token) => token.consumed)).toEqual([false]);
    expect(await stillSignedIn(bob.cookie)).toBe(true);
    expect(await stillSignedIn(alice.cookie)).toBe(false);
    expect(auth.publisher.events.filter((event) => event.type === 'GOOGLE_LINKED')).toEqual([
      expect.objectContaining({ userId: alice.userId }),
    ]);
  });
});
