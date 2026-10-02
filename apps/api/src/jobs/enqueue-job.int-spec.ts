// enqueueJob on real PostgreSQL (B1.2, System Design §4.7): the job is part of
// the caller's transaction, an idempotency key returns the first job, and only
// a registered, schema-valid payload of identifiers is written.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { z } from 'zod';

import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import type { JobType } from '../generated/prisma/client.js';
import { Barrier } from '../testing/barrier.js';
import { createWorkerClient } from '../testing/integration/database.js';
import {
  enqueueTestJob,
  expectOnlyIdentifierPayloads,
  TEST_JOB_SCHEMAS,
} from '../testing/integration/jobs.js';
import { backendPid, deferred, waitUntilBlocked } from '../testing/integration/postgres-locks.js';
import {
  enqueueJob,
  JobIdempotencyMismatchError,
  UnknownJobTypeError,
  type EnqueueJobInput,
} from './enqueue-job.js';
import { JobPayloadError } from './job-payloads.js';

const TIMEOUT_MS = 30_000;

let db: PrismaClient;
let other: PrismaClient;
let observer: PrismaClient;

beforeAll(() => {
  db = createWorkerClient();
  other = createWorkerClient();
  observer = createWorkerClient();
});

afterEach(async () => {
  await expectOnlyIdentifierPayloads(db);
});

afterAll(async () => {
  await Promise.all([db.$disconnect(), other.$disconnect(), observer.$disconnect()]);
});

function input(overrides: Partial<EnqueueJobInput> = {}): EnqueueJobInput {
  return {
    type: 'CLEAN_UPLOAD_ATTEMPT',
    payload: { uploadAttemptId: uuidv7(), cardId: uuidv7() },
    idempotencyKey: `CLEAN_UPLOAD_ATTEMPT:${uuidv7()}`,
    ...overrides,
  };
}

async function jobCount(): Promise<number> {
  return db.job.count();
}

describe('enqueueJob', () => {
  it('writes a PENDING job, due now, that commits with the caller', async () => {
    const id = await enqueueTestJob(db, { maxAttempts: 3 });

    const rows = await db.$queryRaw<
      {
        status: string;
        attempts: number;
        max_attempts: number;
        lease_generation: bigint;
        lease_owner: string | null;
        due: boolean;
      }[]
    >`
      SELECT status::text, attempts, max_attempts, lease_generation, lease_owner,
             run_after <= now() AS due
      FROM jobs WHERE id = ${id}::uuid`;
    expect(rows).toEqual([
      {
        status: 'PENDING',
        attempts: 0,
        max_attempts: 3,
        lease_generation: 0n,
        lease_owner: null,
        due: true,
      },
    ]);
  });

  it('leaves no job when the caller rolls back', async () => {
    const failure = new Error('caller rolls back');
    await expect(
      runInTransaction(db, async (tx) => {
        await enqueueJob(tx, input(), { schemas: TEST_JOB_SCHEMAS });
        expect(await tx.db.job.count()).toBe(1);
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(await jobCount()).toBe(0);
  });

  it('returns the first job for an existing idempotency key and creates no second', async () => {
    const first = input();
    const created = await runInTransaction(db, (tx) =>
      enqueueJob(tx, first, { schemas: TEST_JOB_SCHEMAS }),
    );
    const again = await runInTransaction(db, (tx) =>
      enqueueJob(tx, first, { schemas: TEST_JOB_SCHEMAS }),
    );

    expect(created.created).toBe(true);
    expect(again).toEqual({ id: created.id, created: false });
    expect(await jobCount()).toBe(1);
  });

  it('rejects an existing idempotency key with a different payload', async () => {
    const first = input();
    await runInTransaction(db, (tx) => enqueueJob(tx, first, { schemas: TEST_JOB_SCHEMAS }));

    await expect(
      runInTransaction(db, (tx) =>
        enqueueJob(
          tx,
          { ...first, payload: { uploadAttemptId: uuidv7(), cardId: uuidv7() } },
          { schemas: TEST_JOB_SCHEMAS },
        ),
      ),
    ).rejects.toBeInstanceOf(JobIdempotencyMismatchError);
    expect(await jobCount()).toBe(1);
  });

  it(
    'makes a concurrent enqueue of the same key wait, then return the first job',
    async () => {
      const barrier = new Barrier();
      const shared = input();
      const pidA = deferred<number>();
      const holderHooks = barrier.hooks({ beforeCommit: 'A:before-commit' });
      try {
        const a = barrier.track(
          runInTransaction(db, (tx) => enqueueJob(tx, shared, { schemas: TEST_JOB_SCHEMAS }), {
            hooks: {
              beforeCommit: async (tx) => {
                pidA.resolve(await backendPid(tx.db));
                await holderHooks.beforeCommit?.(tx);
              },
            },
          }),
        );
        await barrier.reached('A:before-commit');

        const pidB = deferred<number>();
        const b = runInTransaction(other, async (tx) => {
          pidB.resolve(await backendPid(tx.db));
          return enqueueJob(tx, shared, { schemas: TEST_JOB_SCHEMAS });
        });
        // PostgreSQL itself shows B waiting on A's uncommitted key.
        await waitUntilBlocked(observer, await pidB.promise, await pidA.promise);

        barrier.release('A:before-commit');
        const [first, second] = await Promise.all([a, b]);
        expect(first.created).toBe(true);
        expect(second).toEqual({ id: first.id, created: false });
        expect(await jobCount()).toBe(1);
      } finally {
        barrier.releaseAll();
      }
    },
    TIMEOUT_MS,
  );

  it('rejects a job type without a registered schema', async () => {
    for (const type of ['PURGE_CARD', 'NOT_A_JOB_TYPE'] as JobType[]) {
      await expect(
        runInTransaction(db, (tx) => enqueueJob(tx, input({ type }))),
      ).rejects.toBeInstanceOf(UnknownJobTypeError);
    }
    expect(await jobCount()).toBe(0);
  });

  it('rejects extra and missing fields without writing anything', async () => {
    const payloads = [
      { uploadAttemptId: uuidv7(), cardId: uuidv7(), note: 'extra' },
      { uploadAttemptId: uuidv7() },
      { uploadAttemptId: 'not-a-uuid', cardId: uuidv7() },
    ];
    for (const payload of payloads) {
      await expect(
        runInTransaction(db, (tx) =>
          enqueueJob(tx, input({ payload }), { schemas: TEST_JOB_SCHEMAS }),
        ),
      ).rejects.toBeInstanceOf(JobPayloadError);
    }
    expect(await jobCount()).toBe(0);
  });

  it('rejects a payload value that is not an identifier, even when its schema allows it', async () => {
    const loose = { CLEAN_UPLOAD_ATTEMPT: z.strictObject({ note: z.string() }) };
    for (const note of [
      'an email address: someone@example.test',
      'dGhpcy1sb29rcy1saWtlLWEtdG9rZW4',
    ]) {
      await expect(
        runInTransaction(db, (tx) =>
          enqueueJob(tx, input({ payload: { note } }), { schemas: loose }),
        ),
      ).rejects.toBeInstanceOf(JobPayloadError);
    }
    expect(await jobCount()).toBe(0);
  });

  it('never quotes a rejected value in the error', async () => {
    const secretLooking = 'value-that-must-not-appear-in-errors';
    const error = await runInTransaction(db, (tx) =>
      enqueueJob(tx, input({ payload: { uploadAttemptId: secretLooking } }), {
        schemas: TEST_JOB_SCHEMAS,
      }),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).message).not.toContain(secretLooking);
  });
});
