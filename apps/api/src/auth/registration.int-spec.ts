// B1.6 registration on real PostgreSQL through real HTTP (System Design §9.2):
// the rows and the job one registration writes, the identical answer for an
// address that already has an account, the race between two registrations of
// one address (barrier, waiting proven from pg_stat_activity / pg_locks), and
// the job delivering a link that verifies.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';

import { ConfigModule, ENVIRONMENT } from '../config/config.module.js';
import { DatabaseModule, PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { EMAIL_TRANSPORT } from '../email/email-transport.js';
import { EmailModule } from '../email/email.module.js';
import { deriveTokenWith, verifierOf } from '../identity/token-derivation.js';
import { JobRunner } from '../jobs/job-runner.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { LOG_DESTINATION, LoggingModule } from '../logging/logging.module.js';
import { at, present } from '../testing/present.js';
import { Barrier } from '../testing/barrier.js';
import { FakeEmailTransport } from '../testing/email/fake-email-transport.js';
import { testEnvironment, testTokenKeys } from '../testing/environment.js';
import {
  type AuthTestApp,
  call,
  identityCounts,
  startAuthApp,
  TEST_PASSWORD,
} from '../testing/http/auth-test-app.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createUser } from '../testing/integration/identity-factories.js';
import { expectOnlyIdentifierPayloads } from '../testing/integration/jobs.js';
import {
  backendPid,
  deferred,
  ungrantedLocks,
  waitForBackendBlockedBy,
} from '../testing/integration/postgres-locks.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import { RegistrationService } from './registration.service.js';

let db: PrismaClient;
let observer: PrismaClient;
let auth: AuthTestApp;

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  auth = await startAuthApp();
});

afterEach(async () => {
  await expectOnlyIdentifierPayloads(db);
  auth.capture.clear();
  auth.publisher.clear();
});

afterAll(async () => {
  await auth.close();
  await db.$disconnect();
  await observer.$disconnect();
});

function register(body: unknown) {
  return call(auth.baseUrl, 'POST', '/auth/register', { body });
}

/** U+1D400 MATHEMATICAL BOLD CAPITAL A: one code point, two UTF-16 units. */
const ASTRAL = '\u{1D400}';

const ADA = { name: '  Ada Lovelace  ', email: '  Ada@Example.test ', password: TEST_PASSWORD };

describe('POST /auth/register', () => {
  it('creates the user, the password credential, a 24-hour verification token and one email job, and sends nothing inline', async () => {
    const response = await register(ADA);
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'accepted' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.sessionCookie).toBeUndefined();

    const users = await db.$queryRaw<
      { id: string; email: string; name: string; email_verified_at: Date | null }[]
    >`SELECT id::text, email::text, name, email_verified_at FROM users`;
    expect(users).toHaveLength(1);
    const user = at(users);
    // Stored trimmed (ERD §1.1); case kept, citext compares without it.
    expect(user).toMatchObject({
      email: 'Ada@Example.test',
      name: 'Ada Lovelace',
      email_verified_at: null,
    });

    const credentials = await db.$queryRaw<
      { user_id: string; password_hash: string; requires_reset: boolean }[]
    >`SELECT user_id::text, password_hash, requires_reset FROM password_credentials`;
    expect(credentials).toHaveLength(1);
    expect(at(credentials).user_id).toBe(user.id);
    expect(at(credentials).requires_reset).toBe(false);
    // The parameters decided at the B1.5 stop point.
    expect(at(credentials).password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);

    const tokens = await db.$queryRaw<
      {
        id: string;
        user_id: string;
        purpose: string;
        token_verifier: Uint8Array;
        token_key_version: number;
        consumed_at: Date | null;
        lifetime_ms: number;
      }[]
    >`SELECT id::text, user_id::text, purpose::text, token_verifier, token_key_version, consumed_at,
             (extract(epoch FROM expires_at - created_at) * 1000)::float8 AS lifetime_ms
      FROM auth_tokens`;
    expect(tokens).toHaveLength(1);
    const token = at(tokens);
    expect(token).toMatchObject({
      user_id: user.id,
      purpose: 'EMAIL_VERIFICATION',
      token_key_version: 1,
      consumed_at: null,
      lifetime_ms: 24 * 60 * 60 * 1000,
    });
    const expected = verifierOf(
      deriveTokenWith(testTokenKeys(), 1, 'EMAIL_VERIFICATION', token.id),
    );
    expect(Buffer.from(token.token_verifier).equals(expected)).toBe(true);

    const jobs = await db.$queryRaw<
      {
        type: string;
        status: string;
        attempts: number;
        payload: unknown;
        idempotency_key: string;
      }[]
    >`SELECT type::text, status::text, attempts, payload, idempotency_key FROM jobs`;
    expect(jobs).toEqual([
      {
        type: 'SEND_EMAIL',
        status: 'PENDING',
        attempts: 0,
        payload: { kind: 'AUTH_TOKEN', tokenId: token.id },
        idempotency_key: `SEND_EMAIL:AUTH_TOKEN:${token.id}`,
      },
    ]);

    // Nothing can be sent inline: the API process has no email transport at all.
    expect(() => {
      auth.app.get(EMAIL_TRANSPORT, { strict: false });
    }).toThrow();
  });

  it('answers an address that already has an account exactly like a new one, and creates nothing', async () => {
    const first = await register(ADA);
    const before = await identityCounts(db);
    const hashBefore = await db.$queryRaw<{ password_hash: string }[]>`
      SELECT password_hash FROM password_credentials`;

    const again = await register({
      name: 'Someone Else',
      email: 'ADA@example.TEST',
      password: 'a different password, also fake',
    });

    expect(again.status).toBe(first.status);
    expect(again.text).toBe(first.text);
    expect(again.headers.get('cache-control')).toBe(first.headers.get('cache-control'));
    expect(await identityCounts(db)).toEqual(before);
    expect(
      await db.$queryRaw<
        { password_hash: string }[]
      >`SELECT password_hash FROM password_credentials`,
    ).toEqual(hashBefore);
  });

  it('creates nothing for the address of a Google-only account (no password is added)', async () => {
    await createUser(db, { email: 'google.user@example.test', emailVerifiedAt: new Date() });
    const before = await identityCounts(db);

    const response = await register({ ...ADA, email: 'Google.User@example.test' });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'accepted' });
    expect(await identityCounts(db)).toEqual(before);
  });

  it('lets exactly one of two concurrent registrations of one address create the account', async () => {
    const service = auth.app.get(RegistrationService);
    const barrier = new Barrier();
    const holder = deferred<number>();
    try {
      const a = barrier.track(
        service.register(
          { name: 'First', email: 'race@example.test', password: TEST_PASSWORD },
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

      const b = barrier.track(
        service.register({ name: 'Second', email: 'RACE@example.test', password: TEST_PASSWORD }),
      );
      // B is blocked on A's uncommitted insert into the unique email index.
      const waiterPid = await waitForBackendBlockedBy(observer, holderPid);
      expect(await ungrantedLocks(observer, waiterPid)).toContainEqual({
        locktype: 'transactionid',
        relation: null,
      });
      // Nothing is committed yet.
      expect(await identityCounts(observer)).toMatchObject({ users: 0, jobs: 0 });

      barrier.release('A:before-commit');
      expect(await a).toEqual({ created: true });
      expect(await b).toEqual({ created: false });
    } finally {
      barrier.releaseAll();
    }

    expect(await identityCounts(db)).toEqual({
      users: 1,
      credentials: 1,
      tokens: 1,
      sessions: 0,
      jobs: 1,
    });
    const users = await db.$queryRaw<{ name: string }[]>`SELECT name FROM users`;
    expect(users).toEqual([{ name: 'First' }]);
  });

  it.each([
    ['a blank name', { ...ADA, name: '   ' }, 'name'],
    ['a name of 101 code points', { ...ADA, name: ASTRAL.repeat(101) }, 'name'],
    ['an invalid email', { ...ADA, email: 'not-an-address' }, 'email'],
    ['a 255-character email', { ...ADA, email: `${'a'.repeat(242)}@example.test` }, 'email'],
    ['a 14-code-point password', { ...ADA, password: 'x'.repeat(14) }, 'password'],
    ['a 129-code-point password', { ...ADA, password: 'x'.repeat(129) }, 'password'],
  ])('rejects %s with VALIDATION_FAILED and creates nothing', async (_label, body, field) => {
    const response = await register(body);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [expect.objectContaining({ location: 'body', path: [field] })],
    });
    expect(await identityCounts(db)).toMatchObject({ users: 0, jobs: 0 });
  });

  it('accepts a 100-code-point name and 15- and 128-code-point passwords (the bounds are inclusive)', async () => {
    const atBounds = [
      { name: ASTRAL.repeat(100), email: 'a@example.test', password: 'p'.repeat(15) },
      { name: 'B', email: 'b@example.test', password: 'p'.repeat(128) },
    ];
    for (const body of atBounds) expect((await register(body)).status).toBe(202);
    expect(await identityCounts(db)).toMatchObject({ users: 2 });
  });

  it('never writes the password or the token to a log line or a response', async () => {
    const response = await register(ADA);
    const tokens = await db.$queryRaw<{ id: string }[]>`SELECT id::text FROM auth_tokens`;
    const token = deriveTokenWith(testTokenKeys(), 1, 'EMAIL_VERIFICATION', at(tokens).id);
    await auth.capture.waitFor((entry) => entry.res !== undefined);

    const logs = auth.capture.raw();
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [TEST_PASSWORD, token, verifierOf(token).toString('hex')]) {
      expect(logs).not.toContain(secret);
      expect(response.text).not.toContain(secret);
    }
  });
});

describe('the registration email job', () => {
  it('delivers, through the worker handler, a link whose token verifies the address', async () => {
    await register(ADA);

    const transport = new FakeEmailTransport();
    const workerLogs = new LogCapture();
    const worker = await Test.createTestingModule({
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
    try {
      expect(await worker.get(JobRunner).runOnce()).toBe(1);
    } finally {
      await worker.close();
    }

    expect(transport.sent).toHaveLength(1);
    const message = at(transport.sent);
    expect(message.to).toBe('Ada@Example.test');
    const match = /#token=([A-Za-z0-9_-]+)/.exec(message.text);
    expect(match).not.toBeNull();

    const verified = await call(auth.baseUrl, 'POST', '/auth/verify-email', {
      body: { token: present(match, 'a token link')[1] },
    });
    expect(verified.status).toBe(200);
    const users = await db.$queryRaw<{ verified: boolean }[]>`
      SELECT email_verified_at IS NOT NULL AS verified FROM users`;
    expect(users).toEqual([{ verified: true }]);
  });
});
