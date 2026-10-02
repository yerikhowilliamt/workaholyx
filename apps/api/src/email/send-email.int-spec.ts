// SEND_EMAIL end to end on real PostgreSQL (B1.4, System Design §4.7, §8.1,
// V-09 token/email part): enqueue in a transaction → job runner → handler →
// a fake transport. Faults are injected in the transport; tokens are aged by
// writing timestamps.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';

import { ConfigModule, ENVIRONMENT, TUNING_VALUES } from '../config/config.module.js';
import { TUNING_VALUES_V1, type TuningValues } from '../config/tuning-values.js';
import { DatabaseModule, PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import type { AuthTokenPurpose } from '../generated/prisma/client.js';
import { deriveTokenWith, verifierOf } from '../identity/token-derivation.js';
import { enqueueJob } from '../jobs/enqueue-job.js';
import { JobPayloadError } from '../jobs/job-payloads.js';
import { JobRunner } from '../jobs/job-runner.js';
import { JobsModule } from '../jobs/jobs.module.js';
import { LoggingModule, LOG_DESTINATION } from '../logging/logging.module.js';
import { FakeEmailTransport } from '../testing/email/fake-email-transport.js';
import {
  FAKE_APP_BASE_URL,
  FAKE_TOKEN_KEY_V1,
  testEnvironment,
  testTokenKeys,
} from '../testing/environment.js';
import { createWorkerClient } from '../testing/integration/database.js';
import {
  createAuthToken,
  createUser,
  randomVerifier,
} from '../testing/integration/identity-factories.js';
import { expectOnlyIdentifierPayloads } from '../testing/integration/jobs.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import { authTokenEmailJob } from './auth-token-email.js';
import { EMAIL_TRANSPORT } from './email-transport.js';
import { EmailModule } from './email.module.js';

const HOUR_MS = 60 * 60 * 1000;
const TUNING: TuningValues = {
  ...TUNING_VALUES_V1,
  jobRunner: { ...TUNING_VALUES_V1.jobRunner, backoffBaseMs: 1_000, backoffCapMs: 4_000 },
};

const capture = new LogCapture();
let db: PrismaClient;
let moduleRef: TestingModule;
let runner: JobRunner;
let transport: FakeEmailTransport;

beforeAll(() => {
  db = createWorkerClient();
});

beforeEach(async () => {
  transport = new FakeEmailTransport();
  moduleRef = await Test.createTestingModule({
    imports: [ConfigModule, LoggingModule, DatabaseModule, JobsModule, EmailModule],
  })
    .overrideProvider(ENVIRONMENT)
    .useValue(testEnvironment({ logLevel: 'debug' }))
    .overrideProvider(LOG_DESTINATION)
    .useValue(capture)
    .overrideProvider(PRISMA_CLIENT)
    .useValue(createWorkerClient())
    .overrideProvider(TUNING_VALUES)
    .useValue(TUNING)
    .overrideProvider(EMAIL_TRANSPORT)
    .useValue(transport)
    .compile();
  moduleRef.useLogger(moduleRef.get(Logger));
  await moduleRef.init();
  runner = moduleRef.get(JobRunner);
});

afterEach(async () => {
  await expectOnlyIdentifierPayloads(db);
  await moduleRef.close();
  capture.clear();
});

afterAll(async () => {
  await db.$disconnect();
});

interface IssuedToken {
  tokenId: string;
  token: string;
  email: string;
  jobId: string;
}

/** A token row as B1.6/B1.11 will write it (verifier of the derived token), plus its email job. */
async function issueToken(
  purpose: AuthTokenPurpose,
  overrides: { expiresAt?: Date; consumedAt?: Date; verifier?: Uint8Array<ArrayBuffer> } = {},
): Promise<IssuedToken> {
  const user = await createUser(db);
  const tokenId = uuidv7();
  const token = deriveTokenWith(testTokenKeys(), 1, purpose, tokenId);
  await createAuthToken(db, {
    id: tokenId,
    userId: user.id,
    purpose,
    tokenVerifier: overrides.verifier ?? new Uint8Array(verifierOf(token)),
    tokenKeyVersion: 1,
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + HOUR_MS),
    consumedAt: overrides.consumedAt ?? null,
  });
  const job = await runInTransaction(db, (tx) => enqueueJob(tx, authTokenEmailJob(tokenId)));
  return { tokenId, token, email: user.email, jobId: job.id };
}

async function jobState(id: string): Promise<{ status: string; last_error: string | null }> {
  const rows = await db.$queryRaw<{ status: string; last_error: string | null }[]>`
    SELECT status::text, last_error FROM jobs WHERE id = ${id}::uuid`;
  const row = rows[0];
  if (row === undefined) throw new Error('job not found');
  return row;
}

function linkIn(text: string): string {
  const match = /https:\/\/\S+#token=[A-Za-z0-9_-]+/.exec(text);
  if (match === null) throw new Error('no link in the message');
  return match[0];
}

describe('SEND_EMAIL for AUTH_TOKEN', () => {
  it.each([
    ['EMAIL_VERIFICATION', '/verify-email', 'Verify your Workaholyx email address', '24 hours'],
    ['PASSWORD_RESET', '/reset-password', 'Reset your Workaholyx password', '1 hour'],
  ] as const)(
    'sends one %s message with the link the row derives',
    async (purpose, path, subject, validFor) => {
      const issued = await issueToken(purpose);

      expect(await runner.runOnce()).toBe(1);

      expect(transport.sent).toHaveLength(1);
      const message = transport.sent[0];
      expect(message).toMatchObject({ to: issued.email, subject });
      const link = linkIn(message?.text ?? '');
      expect(link).toBe(`${FAKE_APP_BASE_URL}${path}#token=${issued.token}`);
      expect(message?.text).toContain(`expires after ${validFor}`);
      // The token in the link verifies against what the row stores.
      const stored = await db.authToken.findUniqueOrThrow({ where: { id: issued.tokenId } });
      expect(Buffer.from(stored.tokenVerifier)).toEqual(
        verifierOf(new URL(link).hash.slice('#token='.length)),
      );
      expect(await jobState(issued.jobId)).toEqual({ status: 'SUCCEEDED', last_error: null });
    },
  );

  it('sends a byte-identical link and Message-ID on the retry after a transport failure', async () => {
    const issued = await issueToken('EMAIL_VERIFICATION');
    transport.failNext(1);

    expect(await runner.runOnce()).toBe(1);
    expect(transport.sent).toHaveLength(0);
    expect(await jobState(issued.jobId)).toEqual({
      status: 'FAILED_RETRYABLE',
      last_error: 'FakeTransportError: ECONNRESET',
    });

    await db.$executeRaw`UPDATE jobs SET run_after = now() WHERE id = ${issued.jobId}::uuid`;
    expect(await runner.runOnce()).toBe(1);

    expect(transport.attempts).toHaveLength(2);
    expect(transport.sent).toHaveLength(1);
    const [first, retry] = transport.attempts;
    expect(Buffer.from(linkIn(retry?.text ?? ''))).toEqual(Buffer.from(linkIn(first?.text ?? '')));
    expect(retry).toEqual(first);
    expect(await jobState(issued.jobId)).toMatchObject({ status: 'SUCCEEDED' });
  });

  it.each([
    ['consumed', { consumedAt: new Date(Date.now() - 60_000) }],
    ['expired', { expiresAt: new Date(Date.now() - HOUR_MS) }],
  ] as const)('sends nothing for a %s token and still succeeds', async (reason, overrides) => {
    const issued = await issueToken('PASSWORD_RESET', overrides);

    expect(await runner.runOnce()).toBe(1);

    expect(transport.attempts).toHaveLength(0);
    expect(await jobState(issued.jobId)).toEqual({ status: 'SUCCEEDED', last_error: null });
    expect(capture.entries().find((e) => e.msg === 'Email not sent')).toMatchObject({
      jobId: issued.jobId,
      skip: reason,
    });
  });

  it('sends nothing when the token row does not exist', async () => {
    const job = await runInTransaction(db, (tx) => enqueueJob(tx, authTokenEmailJob(uuidv7())));

    expect(await runner.runOnce()).toBe(1);

    expect(transport.attempts).toHaveLength(0);
    expect(await jobState(job.id)).toMatchObject({ status: 'SUCCEEDED' });
  });

  it('never emails a GOOGLE_LINK token', async () => {
    const issued = await issueToken('GOOGLE_LINK');

    expect(await runner.runOnce()).toBe(1);

    expect(transport.attempts).toHaveLength(0);
    expect(await jobState(issued.jobId)).toMatchObject({ status: 'SUCCEEDED' });
  });

  it('refuses to send a link that does not match the stored verifier', async () => {
    const issued = await issueToken('EMAIL_VERIFICATION', { verifier: randomVerifier() });

    expect(await runner.runOnce()).toBe(1);

    expect(transport.attempts).toHaveLength(0);
    expect(await jobState(issued.jobId)).toEqual({
      status: 'FAILED_RETRYABLE',
      last_error: 'TokenVerifierMismatchError',
    });
  });

  it('rejects a payload that carries anything but the token row ID', async () => {
    const tokenId = uuidv7();
    const payloads = [
      {
        kind: 'AUTH_TOKEN',
        tokenId,
        token: deriveTokenWith(testTokenKeys(), 1, 'PASSWORD_RESET', tokenId),
      },
      { kind: 'INVITATION', invitationId: tokenId },
      { tokenId },
    ];
    for (const payload of payloads) {
      await expect(
        runInTransaction(db, (tx) => enqueueJob(tx, { ...authTokenEmailJob(tokenId), payload })),
      ).rejects.toBeInstanceOf(JobPayloadError);
    }
    expect(await db.job.count()).toBe(0);
  });

  it('leaves no token, key or verifier in job rows or logs', async () => {
    const sent = await issueToken('EMAIL_VERIFICATION');
    const retried = await issueToken('PASSWORD_RESET');
    transport.failNext(1);
    // Two jobs in one batch: one fails (warn line), one is sent (info line).
    expect(await runner.runOnce()).toBe(2);
    await db.$executeRaw`UPDATE jobs SET run_after = now() WHERE status = 'FAILED_RETRYABLE'`;
    expect(await runner.runOnce()).toBe(1);
    expect(transport.sent).toHaveLength(2);

    const rows = await db.$queryRaw<
      { row: string }[]
    >`SELECT row_to_json(jobs)::text AS row FROM jobs`;
    const jobText = rows.map((r) => r.row).join('\n');
    const logText = capture.raw();
    expect(logText.length).toBeGreaterThan(0);
    const secrets = [
      sent.token,
      retried.token,
      verifierOf(sent.token).toString('hex'),
      verifierOf(retried.token).toString('hex'),
      FAKE_TOKEN_KEY_V1,
      Buffer.from(FAKE_TOKEN_KEY_V1, 'base64url').toString('utf8'),
      Buffer.from(FAKE_TOKEN_KEY_V1, 'base64url').toString('hex'),
    ];
    for (const secret of secrets) {
      expect(jobText).not.toContain(secret);
      expect(logText).not.toContain(secret);
    }
    // The recipient's address is not logged either.
    expect(logText).not.toContain(sent.email);
    expect(logText).not.toContain(retried.email);
  });
});
