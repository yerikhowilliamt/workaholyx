// B1.12 Google sign-in and registration on real PostgreSQL (System Design
// §9.2), with the fake ID-token verifier (the adapter's own checks are in
// `google-auth-id-token-verifier.spec.ts`): a linked subject signs in; an
// unlinked subject with an unused address creates an account without a
// password and signs in; an unlinked subject whose address belongs to an
// account is refused (no merge, PRD AC-31); both branches of the B1 point 3
// rule, the unverified one through the real SEND_EMAIL handler (fake transport)
// and the B1.6 verification route; two concurrent first sign-ins with one
// subject leave one account and the second signs in as it (barrier, waiting
// proven from pg_stat_activity and pg_locks, committed state inspected).
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';

import { ConfigModule, ENVIRONMENT } from '../config/config.module.js';
import { DatabaseModule, PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { EMAIL_TRANSPORT } from '../email/email-transport.js';
import { EmailModule } from '../email/email.module.js';
import { ApiError } from '../http/api-error.js';
import { GoogleIdTokenVerifier } from '../identity/google-id-token-verifier.js';
import { PasswordHasher } from '../identity/password-hasher.js';
import { deriveTokenWith, verifierOf } from '../identity/token-derivation.js';
import { JobRunner } from '../jobs/job-runner.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { LOG_DESTINATION, LoggingModule } from '../logging/logging.module.js';
import { Barrier } from '../testing/barrier.js';
import { FakeEmailTransport } from '../testing/email/fake-email-transport.js';
import { testEnvironment, testTokenKeys } from '../testing/environment.js';
import {
  type AuthTestApp,
  call,
  type CallOptions,
  createPasswordAccount,
  type HttpResult,
  identityCounts,
  startAuthApp,
} from '../testing/http/auth-test-app.js';
import { FakeGoogleIdTokenVerifier } from '../testing/identity/fake-google-id-token-verifier.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createGoogleIdentity, createUser } from '../testing/integration/identity-factories.js';
import { expectOnlyIdentifierPayloads } from '../testing/integration/jobs.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import { present } from '../testing/present.js';
import { GoogleSignInService } from './google-sign-in.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

let db: PrismaClient;
let observer: PrismaClient;
let auth: AuthTestApp;
let google: FakeGoogleIdTokenVerifier;
let worker: TestingModule;
let transport: FakeEmailTransport;
let workerLogs: LogCapture;
let subjectCounter = 0;

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  google = new FakeGoogleIdTokenVerifier();
  auth = await startAuthApp({
    customize: (builder) => builder.overrideProvider(GoogleIdTokenVerifier).useValue(google),
  });
  transport = new FakeEmailTransport();
  workerLogs = new LogCapture();
  worker = await Test.createTestingModule({
    imports: [ConfigModule, LoggingModule, DatabaseModule, JobsModule, EmailModule],
  })
    .overrideProvider(ENVIRONMENT)
    .useValue(testEnvironment({ logLevel: 'debug' }))
    .overrideProvider(LOG_DESTINATION)
    .useValue(workerLogs)
    .overrideProvider(PRISMA_CLIENT)
    .useValue(createWorkerClient())
    .overrideProvider(EMAIL_TRANSPORT)
    .useValue(transport)
    .compile();
  worker.useLogger(worker.get(Logger));
  await worker.init();
});

afterEach(() => {
  auth.capture.clear();
  auth.publisher.clear();
  workerLogs.clear();
  google.verified.length = 0;
  transport.attempts.length = 0;
  transport.sent.length = 0;
});

afterAll(async () => {
  await worker.close();
  await auth.close();
  await db.$disconnect();
  await observer.$disconnect();
});

/** A Google subject no test has used yet. */
function newSubject(): string {
  subjectCounter += 1;
  return `fake-google-subject-${String(process.pid)}-${String(subjectCounter)}`;
}

function googleSignIn(idToken: string, options: CallOptions = {}): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/auth/google', { ...options, body: { idToken } });
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  verified: boolean;
  has_password: boolean;
}

async function usersByEmail(email: string): Promise<UserRow[]> {
  return observer.$queryRaw<UserRow[]>`
    SELECT u.id::text AS id, u.email::text AS email, u.name,
           u.email_verified_at IS NOT NULL AS verified,
           EXISTS (SELECT 1 FROM password_credentials c WHERE c.user_id = u.id) AS has_password
    FROM users u WHERE u.email = ${email}`;
}

async function identities(): Promise<
  { user_id: string; provider_subject: string; email_at_link: string | null }[]
> {
  return observer.$queryRaw`
    SELECT user_id::text AS user_id, provider_subject, email_at_link::text AS email_at_link
    FROM google_identities ORDER BY provider_subject`;
}

async function verificationTokens(userId: string) {
  return observer.$queryRaw<
    { id: string; token_key_version: number; lifetime_ms: number; verifier: Buffer }[]
  >`
    SELECT id::text AS id, token_key_version, token_verifier AS verifier,
           (extract(epoch FROM expires_at - created_at) * 1000)::int AS lifetime_ms
    FROM auth_tokens WHERE user_id = ${userId}::uuid AND purpose = 'EMAIL_VERIFICATION'`;
}

/** Runs the worker once and returns the token of every verification link it sent. */
async function deliverVerificationLinks(): Promise<{ to: string; token: string }[]> {
  await worker.get(JobRunner).runOnce();
  return transport.sent.map((message) => {
    const match = /\/verify-email#token=([A-Za-z0-9_-]+)/.exec(message.text);
    return { to: message.to, token: present(match, 'a verification link')[1] ?? '' };
  });
}

function expectSessionUser(response: HttpResult, user: { email: string; name: string }): string {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.body).toEqual({
    userId: expect.any(String),
    email: user.email,
    name: user.name,
    csrfToken: expect.any(String),
  });
  return present(response.sessionCookie, 'a session cookie');
}

function expectError(response: HttpResult, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(response.body).toMatchObject({ code, details: [] });
  expect(response.sessionCookie).toBeUndefined();
}

describe('POST /auth/google: the three cases', () => {
  it('creates an account without a password for a new subject with an unused address, and signs it in', async () => {
    const subject = newSubject();
    const email = 'fresh.person@gmail.com';
    const response = await googleSignIn(google.issue({ subject, email, name: ' Fresh Person ' }));

    const cookie = expectSessionUser(response, { email, name: 'Fresh Person' });
    const [user, ...others] = await usersByEmail(email);
    expect(others).toEqual([]);
    expect(user).toMatchObject({
      email,
      name: 'Fresh Person',
      verified: true,
      has_password: false,
    });
    expect(await identities()).toEqual([
      { user_id: user?.id, provider_subject: subject, email_at_link: email },
    ]);
    expect(response.body).toMatchObject({ userId: user?.id });
    const me = await call(auth.baseUrl, 'GET', '/me', { cookie });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ userId: user?.id, email });
  });

  it('signs a linked subject in to its account with a new session, revoking the one it carried', async () => {
    const subject = newSubject();
    const first = await googleSignIn(google.issue({ subject, email: 'repeat@gmail.com' }));
    const oldCookie = expectSessionUser(first, { email: 'repeat@gmail.com', name: 'repeat' });
    const userId = (first.body as { userId: string }).userId;
    const oldSessionId = present(
      (
        await observer.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM sessions WHERE user_id = ${userId}::uuid`
      )[0],
    ).id;
    auth.publisher.clear();

    // Google may report another address for the same account later: the
    // subject decides, and the account's address does not change.
    const again = await googleSignIn(
      google.issue({ subject, email: 'renamed@gmail.com', name: 'Other Name' }),
      { cookie: oldCookie },
    );

    const newCookie = expectSessionUser(again, { email: 'repeat@gmail.com', name: 'repeat' });
    expect(newCookie).not.toBe(oldCookie);
    expect((again.body as { userId: string }).userId).toBe(userId);
    expect((await call(auth.baseUrl, 'GET', '/me', { cookie: oldCookie })).status).toBe(401);
    expect((await call(auth.baseUrl, 'GET', '/me', { cookie: newCookie })).status).toBe(200);
    expect(await usersByEmail('renamed@gmail.com')).toEqual([]);
    expect((await identities()).map((row) => row.user_id)).toEqual([userId]);
    expect(auth.publisher.events).toEqual([
      expect.objectContaining({ type: 'SESSION_REVOKED', userId, sessionIds: [oldSessionId] }),
    ]);
  });

  it('signs a linked subject in to its account when the token carries another account’s address', async () => {
    const subject = newSubject();
    const first = await googleSignIn(google.issue({ subject, email: 'owner@gmail.com' }));
    const userId = (first.body as { userId: string }).userId;
    const other = await createPasswordAccount(db, auth.app.get(PasswordHasher), {
      email: 'other.account@example.test',
    });

    const again = await googleSignIn(google.issue({ subject, email: other.email }));

    expectSessionUser(again, { email: 'owner@gmail.com', name: 'owner' });
    expect((again.body as { userId: string }).userId).toBe(userId);
    expect(await usersByEmail(other.email)).toEqual([
      expect.objectContaining({ id: other.userId, has_password: true }),
    ]);
    expect((await identities()).map((row) => row.user_id)).toEqual([userId]);
  });

  // The address only seeds a new account (AC-31): a linked subject signs in
  // without one, or with one the account email rule would refuse.
  it('signs a linked subject in when the token has no address or one that breaks the email rule', async () => {
    const subject = newSubject();
    const first = await googleSignIn(google.issue({ subject, email: 'no.address@gmail.com' }));
    const userId = (first.body as { userId: string }).userId;

    for (const token of [
      google.issue({ subject }),
      google.issue({ subject, email: 'not-an-address' }),
    ]) {
      const again = await googleSignIn(token);
      expectSessionUser(again, { email: 'no.address@gmail.com', name: 'no.address' });
      expect((again.body as { userId: string }).userId).toBe(userId);
    }
    expect(await identityCounts(observer)).toMatchObject({ users: 1 });
  });

  it('refuses an unlinked subject whose address belongs to an account, and writes nothing', async () => {
    const hasher = auth.app.get(PasswordHasher);
    const passwordAccount = await createPasswordAccount(db, hasher, {
      email: 'taken@gmail.com',
    });
    const googleUser = await createUser(db, {
      email: 'linked@gmail.com',
      emailVerifiedAt: new Date(),
    });
    await createGoogleIdentity(db, { userId: googleUser.id, providerSubject: newSubject() });
    const before = await identityCounts(observer);
    const identitiesBefore = await identities();

    for (const email of ['taken@gmail.com', 'TAKEN@Gmail.com', 'linked@gmail.com']) {
      const response = await googleSignIn(google.issue({ subject: newSubject(), email }));
      expectError(response, 409, 'GOOGLE_ACCOUNT_LINK_REQUIRED');
      expect(response.body).toMatchObject({
        message:
          'An account with this email address already exists. Sign in to that account and link Google from its settings.',
      });
    }

    expect(await identityCounts(observer)).toEqual(before);
    expect(await identities()).toEqual(identitiesBefore);
    expect(await usersByEmail(passwordAccount.email)).toEqual([
      expect.objectContaining({ id: passwordAccount.userId, has_password: true }),
    ]);
    expect(auth.publisher.attempts).toBe(0);
  });
});

describe('POST /auth/google: when the address counts as verified (B1 point 3)', () => {
  it('stores a verified Google-hosted address as verified and sends nothing: gmail.com, or an hd claim', async () => {
    const cases = [
      { email: 'hosted@gmail.com' },
      { email: 'Upper.Case@GMAIL.COM' },
      { email: 'staff@workspace-company.test', hostedDomain: 'workspace-company.test' },
    ];
    for (const claims of cases) {
      const response = await googleSignIn(google.issue({ subject: newSubject(), ...claims }));
      expect(response.status).toBe(200);
      expect(await usersByEmail(claims.email)).toEqual([
        expect.objectContaining({ verified: true }),
      ]);
    }
    const counts = await identityCounts(observer);
    expect(counts.tokens).toBe(0);
    expect(counts.jobs).toBe(0);
    expect(await worker.get(JobRunner).runOnce()).toBe(0);
    expect(transport.attempts).toHaveLength(0);
  });

  it('keeps any other address unverified, sends one verification email, and verifies it through the B1.6 route', async () => {
    const subject = newSubject();
    const email = 'third.party@example.test';
    const response = await googleSignIn(google.issue({ subject, email, emailVerified: true }));

    // Signed in and able to use the application before verifying.
    const cookie = expectSessionUser(response, { email, name: 'third.party' });
    expect((await call(auth.baseUrl, 'GET', '/me', { cookie })).status).toBe(200);
    const [user] = await usersByEmail(email);
    expect(user).toMatchObject({ verified: false, has_password: false });
    const userId = present(user).id;

    // One EMAIL_VERIFICATION token (24 h, D-21 verifier) and one SEND_EMAIL job with identifiers only.
    const [token, ...moreTokens] = await verificationTokens(userId);
    expect(moreTokens).toEqual([]);
    const row = present(token);
    expect(row.lifetime_ms).toBe(DAY_MS);
    expect(row.token_key_version).toBe(1);
    expect((await identityCounts(observer)).jobs).toBe(1);
    await expectOnlyIdentifierPayloads(observer);

    // A later sign-in sends nothing more.
    expect((await googleSignIn(google.issue({ subject, email }))).status).toBe(200);
    expect(await verificationTokens(userId)).toHaveLength(1);

    const links = await deliverVerificationLinks();
    expect(links).toHaveLength(1);
    const link = present(links[0]);
    expect(link.to).toBe(email);
    expect(Buffer.from(row.verifier).equals(verifierOf(link.token))).toBe(true);
    expect(
      Buffer.from(row.verifier).equals(
        verifierOf(deriveTokenWith(testTokenKeys(), 1, 'EMAIL_VERIFICATION', row.id)),
      ),
    ).toBe(true);
    expect(await worker.get(JobRunner).runOnce()).toBe(0);
    expect(transport.sent).toHaveLength(1);

    const verified = await call(auth.baseUrl, 'POST', '/auth/verify-email', {
      body: { token: link.token },
    });
    expect(verified.status).toBe(200);
    expect(await usersByEmail(email)).toEqual([expect.objectContaining({ verified: true })]);
  });

  it('keeps the address unverified when Google does not vouch for it, even when it is Google-hosted', async () => {
    const cases = [
      { email: 'unvouched@gmail.com', emailVerified: false },
      { email: 'unvouched@workspace.test', hostedDomain: 'workspace.test', emailVerified: false },
    ];
    for (const claims of cases) {
      expect((await googleSignIn(google.issue({ subject: newSubject(), ...claims }))).status).toBe(
        200,
      );
      const [user] = await usersByEmail(claims.email);
      expect(user).toMatchObject({ verified: false });
      expect(await verificationTokens(present(user).id)).toHaveLength(1);
    }
    expect((await deliverVerificationLinks()).map((link) => link.to).sort()).toEqual([
      'unvouched@gmail.com',
      'unvouched@workspace.test',
    ]);
  });
});

describe('POST /auth/google: input, guards and secrecy', () => {
  it('names the account after the part of the address before the @ when Google sends no name', async () => {
    for (const [name, email, expected] of [
      [undefined, 'no.name@gmail.com', 'no.name'],
      ['   ', 'blank.name@gmail.com', 'blank.name'],
      // 101 code points outside the BMP: cut to the §6.2 limit of 100 code points.
      ['\u{1D504}'.repeat(101), 'long.name@gmail.com', '\u{1D504}'.repeat(100)],
    ] as const) {
      const response = await googleSignIn(
        google.issue({ subject: newSubject(), email, ...(name === undefined ? {} : { name }) }),
      );
      expect(response.status).toBe(200);
      expect(await usersByEmail(email)).toEqual([expect.objectContaining({ name: expected })]);
    }
  });

  it('refuses a token the verifier rejects, or a new subject without an address or with one that breaks the email rule, and writes nothing', async () => {
    const before = await identityCounts(observer);
    expectError(await googleSignIn('not-a-token-the-verifier-issued'), 401, 'GOOGLE_TOKEN_INVALID');
    expectError(
      await googleSignIn(google.issue({ subject: newSubject() })),
      401,
      'GOOGLE_TOKEN_INVALID',
    );
    expectError(
      await googleSignIn(google.issue({ subject: newSubject(), email: 'not-an-address' })),
      401,
      'GOOGLE_TOKEN_INVALID',
    );
    expectError(
      await googleSignIn(
        google.issue({ subject: newSubject(), email: `${'a'.repeat(250)}@x.test` }),
      ),
      401,
      'GOOGLE_TOKEN_INVALID',
    );
    expect(await identityCounts(observer)).toEqual(before);
    expect(await identities()).toEqual([]);
  });

  it('applies the origin check before verifying anything', async () => {
    const token = google.issue({ subject: newSubject(), email: 'origin@gmail.com' });
    for (const origin of ['https://evil.example', null]) {
      expectError(await googleSignIn(token, { origin }), 403, 'ORIGIN_NOT_ALLOWED');
    }
    expect(google.verified).toEqual([]);
    expect(await usersByEmail('origin@gmail.com')).toEqual([]);
  });

  it('requires the CSRF token when the request carries a live session, and only then', async () => {
    const subject = newSubject();
    const cookie = expectSessionUser(
      await googleSignIn(google.issue({ subject, email: 'csrf@gmail.com' })),
      { email: 'csrf@gmail.com', name: 'csrf' },
    );
    const refused = await googleSignIn(google.issue({ subject, email: 'csrf@gmail.com' }), {
      cookie,
      csrfToken: null,
    });
    expectError(refused, 403, 'CSRF_TOKEN_INVALID');
    expect((await call(auth.baseUrl, 'GET', '/me', { cookie })).status).toBe(200);

    const accepted = await googleSignIn(google.issue({ subject, email: 'csrf@gmail.com' }), {
      cookie,
    });
    expect(accepted.status).toBe(200);
  });

  it('never writes the ID token to a log line or a response', async () => {
    const tokens = [
      google.issue({ subject: newSubject(), email: 'logged@gmail.com' }),
      google.issue({ subject: newSubject(), email: 'logged@gmail.com' }),
      'an-invalid-fake-id-token-value',
    ];
    const responses = [];
    for (const token of tokens) responses.push(await googleSignIn(token));
    expect(responses.map((response) => response.status)).toEqual([200, 409, 401]);
    await auth.capture.waitFor((entry) => entry.res !== undefined && entry.errorCode !== undefined);

    const logs = auth.capture.raw();
    for (const token of tokens) {
      expect(logs).not.toContain(token);
      for (const response of responses) expect(response.text).not.toContain(token);
    }
  });
});

describe('two concurrent first sign-ins with one Google subject', () => {
  async function raceFirstSignIns(emailA: string, emailB: string) {
    const subject = newSubject();
    const service = auth.app.get(GoogleSignInService);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let outcomeB: unknown;
    let outcomeA: unknown;
    try {
      // A creates the user and identity and pauses before COMMIT.
      const a = barrier.track(
        service.signIn(google.issue({ subject, email: emailA }), undefined, {
          hooks: {
            beforeCommit: async (tx) => {
              holder.resolve(await backendPid(tx.db));
              await barrier.arrive('A:before-commit');
            },
          },
        }),
      );
      await barrier.reached('A:before-commit');
      const holderPid = await holder.promise;

      const b = service.signIn(google.issue({ subject, email: emailB }), undefined).then(
        (signedIn) => signedIn,
        (error: unknown) => error,
      );
      // B waits on A's uncommitted insert (pg_stat_activity + an ungranted pg_locks row).
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);
      // Nothing committed while A is paused.
      expect(await identities()).toEqual([]);
      expect(await usersByEmail(emailA)).toEqual([]);

      barrier.release('A:before-commit');
      outcomeA = await a;
      outcomeB = await b;
    } finally {
      barrier.releaseAll();
    }
    return { subject, outcomeA, outcomeB };
  }

  it('leaves exactly one account, and the second signs in as it (same address: waits on users.email)', async () => {
    const { subject, outcomeA, outcomeB } = await raceFirstSignIns(
      'race@gmail.com',
      'race@gmail.com',
    );

    expect(outcomeB).not.toBeInstanceOf(Error);
    const a = outcomeA as { user: { userId: string }; created: boolean; sessionId: string };
    const b = outcomeB as { user: { userId: string }; created: boolean; sessionId: string };
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.user.userId).toBe(a.user.userId);
    expect(b.sessionId).not.toBe(a.sessionId);
    // Committed state: one user, one identity, two live sessions of that user.
    expect(await usersByEmail('race@gmail.com')).toEqual([
      expect.objectContaining({ id: a.user.userId }),
    ]);
    expect(await identities()).toEqual([
      { user_id: a.user.userId, provider_subject: subject, email_at_link: 'race@gmail.com' },
    ]);
    const counts = await identityCounts(observer);
    expect(counts.users).toBe(1);
    expect(counts.sessions).toBe(2);
  });

  it('leaves exactly one account when the two tokens carry different addresses (waits on the subject)', async () => {
    const { outcomeA, outcomeB } = await raceFirstSignIns(
      'first.address@gmail.com',
      'second.address@gmail.com',
    );

    const a = outcomeA as { user: { userId: string } };
    const b = outcomeB as { user: { userId: string }; created: boolean };
    expect(b).not.toBeInstanceOf(ApiError);
    expect(b.created).toBe(false);
    expect(b.user.userId).toBe(a.user.userId);
    // B's own new user was rolled back with its transaction.
    expect(await usersByEmail('second.address@gmail.com')).toEqual([]);
    expect((await identityCounts(observer)).users).toBe(1);
    expect(await identities()).toHaveLength(1);
  });
});
