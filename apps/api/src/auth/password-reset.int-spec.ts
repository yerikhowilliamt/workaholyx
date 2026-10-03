// B1.11 password reset on real PostgreSQL (System Design §9.2): the request
// answers the same for every address and writes a token and a job only for a
// password account; the emailed link (sent by the real SEND_EMAIL handler with
// a fake transport) resets the password, revokes every session and consumes
// the other reset tokens; two confirmations of one token leave exactly one
// success (barrier, waiting proven from pg_stat_activity and pg_locks,
// committed state inspected); events are published only after commit. Tokens
// are aged by writing timestamps.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';

import { ConfigModule, ENVIRONMENT } from '../config/config.module.js';
import { DatabaseModule, PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { uuidv7 } from '../database/uuidv7.js';
import { EMAIL_TRANSPORT } from '../email/email-transport.js';
import { EmailModule } from '../email/email.module.js';
import { ApiError } from '../http/api-error.js';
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
  createPasswordAccount,
  type HttpResult,
  identityCounts,
  signIn,
  startAuthApp,
  TEST_PASSWORD,
  type TestAccount,
} from '../testing/http/auth-test-app.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createAuthToken, createUser } from '../testing/integration/identity-factories.js';
import { expectOnlyIdentifierPayloads } from '../testing/integration/jobs.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import { at, present } from '../testing/present.js';
import { PasswordResetService } from './password-reset.service.js';

const HOUR_MS = 60 * 60 * 1000;
/** New passwords: 15+ code points, obviously fake. */
const NEW_PASSWORD = 'new fake password for the reset test';
const OTHER_NEW_PASSWORD = 'another fake password for the race';

let db: PrismaClient;
let observer: PrismaClient;
let auth: AuthTestApp;
let hasher: PasswordHasher;
let worker: TestingModule;
let transport: FakeEmailTransport;
let workerLogs: LogCapture;

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  auth = await startAuthApp();
  hasher = auth.app.get(PasswordHasher);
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
  transport.attempts.length = 0;
  transport.sent.length = 0;
});

afterAll(async () => {
  await worker.close();
  await auth.close();
  await db.$disconnect();
  await observer.$disconnect();
});

function requestReset(email: string): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/auth/password-reset/request', { body: { email } });
}

function confirmReset(token: string, newPassword = NEW_PASSWORD): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/auth/password-reset/confirm', {
    body: { token, newPassword },
  });
}

function login(email: string, password: string): Promise<HttpResult> {
  return call(auth.baseUrl, 'POST', '/auth/login', { body: { email, password } });
}

/** Runs the worker once and returns the token of every reset link it sent. */
async function deliverResetLinks(): Promise<string[]> {
  await worker.get(JobRunner).runOnce();
  return transport.sent.map((message) => {
    const match = /\/reset-password#token=([A-Za-z0-9_-]+)/.exec(message.text);
    return present(match, 'a reset link')[1] ?? '';
  });
}

async function resetTokens(userId: string) {
  return db.$queryRaw<
    { id: string; token_key_version: number; lifetime_ms: number; consumed: boolean }[]
  >`
    SELECT id::text AS id, token_key_version,
           (extract(epoch FROM expires_at - created_at) * 1000)::int AS lifetime_ms,
           consumed_at IS NOT NULL AS consumed
    FROM auth_tokens WHERE user_id = ${userId}::uuid AND purpose = 'PASSWORD_RESET'
    ORDER BY created_at, id`;
}

async function credential(userId: string): Promise<{ hash: string; requiresReset: boolean }> {
  const rows = await observer.$queryRaw<{ hash: string; requires_reset: boolean }[]>`
    SELECT password_hash AS hash, requires_reset FROM password_credentials
    WHERE user_id = ${userId}::uuid`;
  const row = at(rows);
  return { hash: row.hash, requiresReset: row.requires_reset };
}

/** A reset token row written the way the request writes it, with its raw token. */
async function issueToken(
  account: TestAccount,
  overrides: { expiresAt?: Date; consumedAt?: Date } = {},
): Promise<{ tokenId: string; token: string }> {
  const tokenId = uuidv7();
  const token = deriveTokenWith(testTokenKeys(), 1, 'PASSWORD_RESET', tokenId);
  await createAuthToken(db, {
    id: tokenId,
    userId: account.userId,
    purpose: 'PASSWORD_RESET',
    tokenVerifier: new Uint8Array(verifierOf(token)),
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + HOUR_MS),
    consumedAt: overrides.consumedAt ?? null,
  });
  return { tokenId, token };
}

describe('POST /auth/password-reset/request', () => {
  it('answers an unknown address, a Google-only account and a password account identically, writing only for the last', async () => {
    const withPassword = await createPasswordAccount(db, hasher, { email: 'pat@example.test' });
    await createUser(db, { email: 'gail@example.test', emailVerifiedAt: new Date() }); // no credential
    const before = await identityCounts(db);

    const responses = [
      await requestReset('nobody@example.test'),
      await requestReset('gail@example.test'),
      await requestReset('PAT@example.test'),
    ];
    for (const response of responses) {
      expect(response.status).toBe(202);
      expect(response.body).toEqual({ status: 'accepted' });
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(new Set(responses.map((response) => response.text)).size).toBe(1);

    const after = await identityCounts(db);
    expect(after).toEqual({ ...before, tokens: before.tokens + 1, jobs: before.jobs + 1 });
    const tokens = await resetTokens(withPassword.userId);
    expect(tokens).toEqual([
      { id: expect.any(String), token_key_version: 1, lifetime_ms: HOUR_MS, consumed: false },
    ]);
    const tokenId = at(tokens).id;
    const verifiers = await db.$queryRaw<{ token_verifier: Uint8Array }[]>`
      SELECT token_verifier FROM auth_tokens WHERE id = ${tokenId}::uuid`;
    expect(Buffer.from(at(verifiers).token_verifier)).toEqual(
      verifierOf(deriveTokenWith(testTokenKeys(), 1, 'PASSWORD_RESET', tokenId)),
    );
    const jobs = await db.$queryRaw<{ type: string; status: string; payload: unknown }[]>`
      SELECT type::text AS type, status::text AS status, payload FROM jobs`;
    expect(jobs).toEqual([
      { type: 'SEND_EMAIL', status: 'PENDING', payload: { kind: 'AUTH_TOKEN', tokenId } },
    ]);
    await expectOnlyIdentifierPayloads(db);
    expect(transport.attempts).toHaveLength(0); // nothing sent inline
  });

  it('also writes a token for a password account that is unverified or marked for reset', async () => {
    const unverified = await createPasswordAccount(db, hasher, { verified: false });
    const marked = await createPasswordAccount(db, hasher, { requiresReset: true });
    await requestReset(unverified.email);
    await requestReset(marked.email);
    expect(await resetTokens(unverified.userId)).toHaveLength(1);
    expect(await resetTokens(marked.userId)).toHaveLength(1);
  });
});

describe('POST /auth/password-reset/confirm', () => {
  it('resets through the emailed link: every old session is rejected and only the new password signs in', async () => {
    const account = await createPasswordAccount(db, hasher);
    const sessions = [await signIn(auth.baseUrl, account), await signIn(auth.baseUrl, account)];
    // Restore reconciliation may have marked the credential; a reset clears it.
    await db.$executeRaw`
      UPDATE password_credentials SET requires_reset = true WHERE user_id = ${account.userId}::uuid`;
    const sessionIds = (
      await db.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM sessions
        WHERE user_id = ${account.userId}::uuid AND revoked_at IS NULL ORDER BY id`
    ).map((row) => row.id);
    expect(sessionIds).toHaveLength(2);
    auth.publisher.clear();

    expect((await requestReset(account.email)).status).toBe(202);
    const [token] = await deliverResetLinks();
    expect(at(transport.sent).to).toBe(account.email);

    const confirmed = await confirmReset(present(token, 'the emailed token'));
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toEqual({ status: 'reset' });
    expect(confirmed.headers.get('cache-control')).toBe('no-store');

    for (const cookie of sessions) {
      expect((await call(auth.baseUrl, 'GET', '/me', { cookie })).status).toBe(401);
    }
    expect((await login(account.email, TEST_PASSWORD)).status).toBe(401);
    expect((await login(account.email, NEW_PASSWORD)).status).toBe(200);
    expect((await credential(account.userId)).requiresReset).toBe(false);

    expect(auth.publisher.events.slice(0, 2)).toEqual(
      expect.arrayContaining([
        {
          type: 'SESSION_REVOKED',
          userId: account.userId,
          sessionIds,
          occurredAt: expect.any(Date),
        },
        { type: 'PASSWORD_RESET', userId: account.userId, occurredAt: expect.any(Date) },
      ]),
    );
  });

  it("consumes the user's other unused reset tokens, and no one else's", async () => {
    const account = await createPasswordAccount(db, hasher);
    const stranger = await createPasswordAccount(db, hasher);
    const first = await issueToken(account);
    const second = await issueToken(account);
    const theirs = await issueToken(stranger);

    expect((await confirmReset(first.token)).status).toBe(200);
    expect((await resetTokens(account.userId)).map((token) => token.consumed)).toEqual([
      true,
      true,
    ]);
    expect((await confirmReset(second.token)).body).toMatchObject({ code: 'INVALID_TOKEN' });
    expect((await resetTokens(stranger.userId)).map((token) => token.consumed)).toEqual([false]);
    expect((await confirmReset(theirs.token)).status).toBe(200);
  });

  it('answers an expired, consumed, unknown or other-purpose token with one generic error and changes nothing', async () => {
    const account = await createPasswordAccount(db, hasher);
    const sessionCookie = await signIn(auth.baseUrl, account);
    const hashBefore = (await credential(account.userId)).hash;
    const expired = await issueToken(account, { expiresAt: new Date(Date.now() - 1_000) });
    const consumed = await issueToken(account, { consumedAt: new Date(Date.now() - 60_000) });
    const atBoundary = await issueToken(account);
    await db.$executeRaw`
      UPDATE auth_tokens SET expires_at = now() WHERE id = ${atBoundary.tokenId}::uuid`;
    const verificationId = uuidv7();
    const verification = deriveTokenWith(testTokenKeys(), 1, 'EMAIL_VERIFICATION', verificationId);
    await createAuthToken(db, {
      id: verificationId,
      userId: account.userId,
      purpose: 'EMAIL_VERIFICATION',
      tokenVerifier: new Uint8Array(verifierOf(verification)),
    });
    const unknown = deriveTokenWith(testTokenKeys(), 1, 'PASSWORD_RESET', uuidv7());

    const responses = [];
    for (const token of [
      expired.token,
      consumed.token,
      atBoundary.token,
      verification,
      unknown,
      'not-even-a-token',
    ]) {
      responses.push(await confirmReset(token));
    }
    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        code: 'INVALID_TOKEN',
        message: 'The link is invalid, expired or already used.',
        details: [],
      });
    }
    const withoutIds = responses.map((r) => ({ ...(r.body as object), requestId: '' }));
    expect(new Set(withoutIds.map((body) => JSON.stringify(body))).size).toBe(1);

    expect((await credential(account.userId)).hash).toBe(hashBefore);
    expect((await call(auth.baseUrl, 'GET', '/me', { cookie: sessionCookie })).status).toBe(200);
    expect(auth.publisher.events).toEqual([]);
  });

  it('rejects the second use of a token', async () => {
    const account = await createPasswordAccount(db, hasher);
    const issued = await issueToken(account);
    expect((await confirmReset(issued.token)).status).toBe(200);
    const second = await confirmReset(issued.token, OTHER_NEW_PASSWORD);
    expect(second.status).toBe(400);
    expect(second.body).toMatchObject({ code: 'INVALID_TOKEN' });
    expect(await hasher.verify(NEW_PASSWORD, (await credential(account.userId)).hash)).toBe(true);
  });

  it('gives exactly one success when two confirmations of one token race', async () => {
    const account = await createPasswordAccount(db, hasher);
    const issued = await issueToken(account);
    const hashBefore = (await credential(account.userId)).hash;
    const service = auth.app.get(PasswordResetService);
    const barrier = new Barrier();
    const holder = deferred<number>();
    let outcomeB: unknown;
    try {
      // A consumes the token and pauses before COMMIT, holding the credential row.
      const a = barrier.track(
        service.confirm(issued.token, NEW_PASSWORD, {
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

      const b = service.confirm(issued.token, OTHER_NEW_PASSWORD).then(
        () => 'reset',
        (error: unknown) => error,
      );
      // B waits for A's lock (pg_stat_activity + an ungranted pg_locks row).
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect((await ungrantedLocks(observer, waiterPid)).length).toBeGreaterThan(0);
      // Nothing committed while A is paused, and nothing published.
      expect((await resetTokens(account.userId)).map((token) => token.consumed)).toEqual([false]);
      expect((await credential(account.userId)).hash).toBe(hashBefore);
      expect(auth.publisher.attempts).toBe(0);

      barrier.release('A:before-commit');
      await a;
      outcomeB = await b;
    } finally {
      barrier.releaseAll();
    }

    expect(outcomeB).toBeInstanceOf(ApiError);
    expect((outcomeB as ApiError).code).toBe('INVALID_TOKEN');
    // Committed state: A's password, the token consumed once, one reset event.
    const after = await credential(account.userId);
    expect(await hasher.verify(NEW_PASSWORD, after.hash)).toBe(true);
    expect(await hasher.verify(OTHER_NEW_PASSWORD, after.hash)).toBe(false);
    expect((await resetTokens(account.userId)).map((token) => token.consumed)).toEqual([true]);
    expect(auth.publisher.events.filter((event) => event.type === 'PASSWORD_RESET')).toHaveLength(
      1,
    );
  });

  it('publishes nothing when the transaction rolls back', async () => {
    const account = await createPasswordAccount(db, hasher);
    const sessionCookie = await signIn(auth.baseUrl, account);
    auth.publisher.clear();
    const issued = await issueToken(account);
    const service = auth.app.get(PasswordResetService);

    await expect(
      service.confirm(issued.token, NEW_PASSWORD, {
        hooks: {
          beforeCommit: () => {
            throw new Error('injected failure before commit');
          },
        },
      }),
    ).rejects.toThrow('injected failure before commit');

    expect(auth.publisher.attempts).toBe(0);
    expect((await resetTokens(account.userId)).map((token) => token.consumed)).toEqual([false]);
    expect((await call(auth.baseUrl, 'GET', '/me', { cookie: sessionCookie })).status).toBe(200);
    expect((await confirmReset(issued.token)).status).toBe(200);
  });

  it('emails the same link when the job is retried after a transport failure', async () => {
    const account = await createPasswordAccount(db, hasher);
    await requestReset(account.email);
    transport.failNext(1);
    expect(await worker.get(JobRunner).runOnce()).toBe(1);
    expect(transport.sent).toHaveLength(0);
    await db.$executeRaw`UPDATE jobs SET run_after = now()`;
    const [token] = await deliverResetLinks();

    expect(transport.attempts).toHaveLength(2);
    const [first, retry] = transport.attempts;
    expect(retry?.text).toBe(first?.text);
    expect((await confirmReset(present(token, 'the emailed token'))).status).toBe(200);
  });

  it('never writes the new password or the token to a log line or a response', async () => {
    const account = await createPasswordAccount(db, hasher);
    await requestReset(account.email);
    const [token] = await deliverResetLinks();
    const raw = present(token, 'the emailed token');
    const responses = [
      await confirmReset(raw),
      await confirmReset(raw, OTHER_NEW_PASSWORD),
      await confirmReset(raw, 'short'),
    ];
    await auth.capture.waitFor((entry) => entry.res !== undefined && entry.errorCode !== undefined);

    const logs = auth.capture.raw() + workerLogs.raw();
    for (const secret of [raw, verifierOf(raw).toString('hex'), NEW_PASSWORD, OTHER_NEW_PASSWORD]) {
      expect(logs).not.toContain(secret);
      for (const response of responses) expect(response.text).not.toContain(secret);
    }
  });
});
