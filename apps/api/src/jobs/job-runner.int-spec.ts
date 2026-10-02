// The job runner on real PostgreSQL (B1.3, System Design §4.7, §4.8.3 "Jobs").
// Each runner is a Nest testing context with its own Prisma client, named by
// `application_name`, so pg_stat_activity can tell the runners apart. Handlers
// are controlled with deferred promises (a handler "never returns" until the
// test releases it); a lease is expired by writing `lease_expires_at`, a retry
// made due by writing `run_after`. Nothing sleeps.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';

import { ConfigModule, ENVIRONMENT, TUNING_VALUES } from '../config/config.module.js';
import { TUNING_VALUES_V1, type TuningValues } from '../config/tuning-values.js';
import { DatabaseModule, PRISMA_CLIENT } from '../database/database.module.js';
import { createPrismaClient, type PrismaClient } from '../database/prisma-client.js';
import { LoggingModule, LOG_DESTINATION } from '../logging/logging.module.js';
import { testEnvironment } from '../testing/environment.js';
import {
  createWorkerClient,
  withDatabase,
  workerDatabaseName,
} from '../testing/integration/database.js';
import { enqueueTestJob, expectOnlyIdentifierPayloads } from '../testing/integration/jobs.js';
import { deferred, type Deferred } from '../testing/integration/postgres-locks.js';
import { LogCapture, type LogEntry } from '../testing/logging/log-capture.js';
import type { JobContext, JobHandler } from './job-handler.js';
import { JobHandlerRegistry } from './job-handler.js';
import { JobRunner } from './job-runner.js';
import { JobsModule } from './jobs.module.js';

const TIMEOUT_MS = 30_000;

/** Long lease and timeout: a test expires leases itself, never by waiting. */
const TUNING: TuningValues = {
  ...TUNING_VALUES_V1,
  jobRunner: {
    ...TUNING_VALUES_V1.jobRunner,
    leaseMs: 10 * 60_000,
    pollIntervalMs: 20,
    backoffBaseMs: 1_000,
    backoffCapMs: 4_000,
    shutdownTimeoutMs: 20_000,
  },
};

// nestjs-pino keeps one root logger per process (B0.10), so every runner of
// this file writes to this one capture.
const capture = new LogCapture();
let observer: PrismaClient;
const opened: TestingModule[] = [];

interface Runner {
  module: TestingModule;
  runner: JobRunner;
}

/** A handler for the test job type whose behavior each test sets. */
class TestHandler implements JobHandler {
  readonly type = 'CLEAN_UPLOAD_ATTEMPT' as const;
  readonly calls: JobContext[] = [];
  constructor(private readonly behavior: (job: JobContext) => Promise<void>) {}
  async handle(job: JobContext): Promise<void> {
    this.calls.push(job);
    await this.behavior(job);
  }
}

async function startRunner(
  name: string,
  handler: JobHandler | undefined,
  tuning: TuningValues = TUNING,
): Promise<Runner> {
  const url = new URL(withDatabase(workerDatabaseName()));
  url.searchParams.set('application_name', name);
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule, LoggingModule, DatabaseModule, JobsModule],
  })
    .overrideProvider(ENVIRONMENT)
    .useValue(testEnvironment({ logLevel: 'info' }))
    .overrideProvider(LOG_DESTINATION)
    .useValue(capture)
    .overrideProvider(PRISMA_CLIENT)
    .useValue(createPrismaClient(url.toString()))
    .overrideProvider(TUNING_VALUES)
    .useValue(tuning)
    .compile();
  moduleRef.useLogger(moduleRef.get(Logger));
  await moduleRef.init();
  if (handler !== undefined) moduleRef.get(JobHandlerRegistry).register(handler);
  opened.push(moduleRef);
  return { module: moduleRef, runner: moduleRef.get(JobRunner) };
}

interface JobRow {
  status: string;
  attempts: number;
  lease_generation: bigint;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  completed: boolean;
}

async function jobRow(id: string): Promise<JobRow> {
  const rows = await observer.$queryRaw<JobRow[]>`
    SELECT status::text, attempts, lease_generation, lease_owner, lease_expires_at, last_error,
           completed_at IS NOT NULL AS completed
    FROM jobs WHERE id = ${id}::uuid`;
  const row = rows[0];
  if (row === undefined) throw new Error('job not found');
  return row;
}

async function expireLease(id: string): Promise<void> {
  await observer.$executeRaw`
    UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`;
}

async function makeDue(id: string): Promise<void> {
  await observer.$executeRaw`UPDATE jobs SET run_after = now() WHERE id = ${id}::uuid`;
}

/** Sessions of a runner's client that are inside a transaction, and all of its sessions. */
async function sessionsOf(name: string): Promise<{ total: number; inTransaction: number }> {
  const rows = await observer.$queryRaw<{ total: bigint; in_transaction: bigint }[]>`
    SELECT count(*) AS total, count(*) FILTER (WHERE xact_start IS NOT NULL) AS in_transaction
    FROM pg_stat_activity WHERE application_name = ${name}`;
  return {
    total: Number(rows[0]?.total ?? 0),
    inTransaction: Number(rows[0]?.in_transaction ?? -1),
  };
}

function entriesWith(message: string): LogEntry[] {
  return capture.entries().filter((entry) => entry.msg === message);
}

beforeAll(() => {
  observer = createWorkerClient();
});

afterEach(async () => {
  await expectOnlyIdentifierPayloads(observer);
  while (opened.length > 0) await opened.pop()?.close();
  capture.clear();
});

afterAll(async () => {
  await observer.$disconnect();
});

describe('JobRunner', () => {
  it('runs a due job outside any transaction and records SUCCEEDED', async () => {
    const id = await enqueueTestJob(observer);
    const handler = new TestHandler(() => Promise.resolve());
    const { runner } = await startRunner('runner-a', handler);

    expect(await runner.runOnce()).toBe(1);

    expect(handler.calls.map((c) => [c.id, c.attempt, c.leaseGeneration])).toEqual([[id, 1, 1n]]);
    expect(await jobRow(id)).toMatchObject({
      status: 'SUCCEEDED',
      attempts: 1,
      lease_generation: 1n,
      lease_expires_at: null,
      last_error: null,
      completed: true,
    });
  });

  it.each([
    ['fails', 'succeeds', 'SUCCEEDED'],
    ['succeeds', 'fails', 'FAILED_RETRYABLE'],
  ])(
    'records nothing from a stalled worker whose lease was reclaimed (stalled %s, second %s)',
    async (stalledResult, secondResult, finalStatus) => {
      const id = await enqueueTestJob(observer, { maxAttempts: 5 });
      const entered = deferred();
      const gate: Deferred<void> = deferred();
      const stalled = new TestHandler(async () => {
        entered.resolve();
        await gate.promise;
        if (stalledResult === 'fails') throw new Error('stalled worker failure');
      });
      const second = new TestHandler(() =>
        secondResult === 'fails'
          ? Promise.reject(new Error('second worker failure'))
          : Promise.resolve(),
      );
      const a = await startRunner('runner-a', stalled);
      const b = await startRunner('runner-b', second);
      try {
        const aRun = a.runner.runOnce();
        await entered.promise;

        // A's handler is running; A's database sessions hold no transaction open.
        const sessions = await sessionsOf('runner-a');
        expect(sessions.total).toBeGreaterThan(0);
        expect(sessions.inTransaction).toBe(0);

        await expireLease(id);
        expect(await b.runner.runOnce()).toBe(1);
        expect(second.calls.map((c) => [c.attempt, c.leaseGeneration])).toEqual([[2, 2n]]);
        const afterSecond = await jobRow(id);
        expect(afterSecond.status).toBe(finalStatus);

        gate.resolve();
        await aRun;

        expect(await jobRow(id)).toEqual(afterSecond);
        expect(afterSecond).toMatchObject({
          lease_generation: 2n,
          attempts: 2,
          lease_owner: b.runner.workerId,
        });
        const notRecorded = entriesWith('Job result not recorded: the lease was reclaimed');
        expect(notRecorded).toHaveLength(1);
        expect(notRecorded[0]).toMatchObject({
          level: 'warn',
          jobId: id,
          jobType: 'CLEAN_UPLOAD_ATTEMPT',
          leaseGeneration: '1',
          outcome: stalledResult === 'fails' ? 'failed' : 'succeeded',
        });
      } finally {
        gate.resolve();
      }
    },
    TIMEOUT_MS,
  );

  it(
    'reclaims a job whose handler never returns once its lease has expired, and completes it',
    async () => {
      const id = await enqueueTestJob(observer);
      const entered = deferred();
      const never = deferred();
      const crashed = new TestHandler(async () => {
        entered.resolve();
        await never.promise; // stands in for a process that died mid-job
      });
      const a = await startRunner('runner-a', crashed);
      const b = await startRunner('runner-b', new TestHandler(() => Promise.resolve()));
      const aRun = a.runner.runOnce();
      try {
        await entered.promise;
        expect(await jobRow(id)).toMatchObject({
          status: 'RUNNING',
          lease_owner: a.runner.workerId,
        });

        // Not expired yet: the second runner finds nothing.
        expect(await b.runner.runOnce()).toBe(0);

        await expireLease(id);
        expect(await b.runner.runOnce()).toBe(1);

        expect(await jobRow(id)).toMatchObject({
          status: 'SUCCEEDED',
          lease_generation: 2n,
          attempts: 2,
          lease_owner: b.runner.workerId,
          completed: true,
        });
      } finally {
        never.resolve();
        await aRun;
      }
    },
    TIMEOUT_MS,
  );

  it(
    'retries a failing job with growing, capped delays and marks it DEAD after maxAttempts',
    async () => {
      const id = await enqueueTestJob(observer, { maxAttempts: 5 });
      const failing = new TestHandler((job) => {
        const error = new Error(`handler failed on ${JSON.stringify(job.payload)}`);
        return Promise.reject(error);
      });
      const { runner } = await startRunner('runner-a', failing);

      const measured: number[] = [];
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        expect(await runner.runOnce()).toBe(1);
        // run_after = now() + delay, written by the recording statement; its
        // commit timestamp is a moment after that statement's now().
        const rows = await observer.$queryRaw<{ status: string; delay_ms: number }[]>`
          SELECT status::text,
                 (EXTRACT(EPOCH FROM run_after - pg_xact_commit_timestamp(xmin)) * 1000)::float8 AS delay_ms
          FROM jobs WHERE id = ${id}::uuid`;
        expect(rows[0]?.status).toBe('FAILED_RETRYABLE');
        measured.push(rows[0]?.delay_ms ?? Number.NaN);
        // Not due until run_after: the next claim finds nothing.
        expect(await runner.runOnce()).toBe(0);
        await makeDue(id);
      }
      const expected = [1_000, 2_000, 4_000, 4_000];
      measured.forEach((delay, i) => {
        expect(delay).toBeLessThanOrEqual(expected[i] ?? 0);
        expect(delay).toBeGreaterThan((expected[i] ?? 0) - 500);
      });

      expect(await runner.runOnce()).toBe(1);
      const dead = await jobRow(id);
      expect(dead).toMatchObject({ status: 'DEAD', attempts: 5, lease_expires_at: null });
      expect(await runner.runOnce()).toBe(0);
      expect(failing.calls).toHaveLength(5);

      // lastError: the error class only, never the payload or a stack line.
      expect(dead.last_error).toBe('Error');
      const payload = failing.calls[0]?.payload as Record<string, string>;
      for (const value of Object.values(payload)) expect(capture.raw()).not.toContain(value);

      const deadLines = entriesWith('Job is dead');
      expect(deadLines).toHaveLength(1);
      expect(deadLines[0]).toMatchObject({
        level: 'error',
        jobId: id,
        jobType: 'CLEAN_UPLOAD_ATTEMPT',
      });
      // The line carries the job's ID and type and nothing else of the job.
      const fields = Object.keys(deadLines[0] ?? {}).filter(
        (key) => !['level', 'time', 'msg', 'context', 'pid', 'hostname'].includes(key),
      );
      expect(fields.sort()).toEqual(['jobId', 'jobType']);
    },
    TIMEOUT_MS,
  );

  it('fails a job whose type has no handler, naming only the error class', async () => {
    const id = await enqueueTestJob(observer, { maxAttempts: 2 });
    const { runner } = await startRunner('runner-a', undefined);

    expect(await runner.runOnce()).toBe(1);

    expect(await jobRow(id)).toMatchObject({
      status: 'FAILED_RETRYABLE',
      last_error: 'MissingJobHandlerError',
    });
  });

  it(
    'marks DEAD a job whose lease expired on its last attempt, so a stalled worker cannot record it',
    async () => {
      const id = await enqueueTestJob(observer, { maxAttempts: 1 });
      const entered = deferred();
      const gate = deferred();
      const a = await startRunner(
        'runner-a',
        new TestHandler(async () => {
          entered.resolve();
          await gate.promise;
        }),
      );
      const secondHandler = new TestHandler(() => Promise.resolve());
      const b = await startRunner('runner-b', secondHandler);
      const aRun = a.runner.runOnce();
      try {
        await entered.promise;
        await expireLease(id);

        expect(await b.runner.runOnce()).toBe(0);
        expect(secondHandler.calls).toHaveLength(0);
        const dead = await jobRow(id);
        expect(dead).toMatchObject({
          status: 'DEAD',
          lease_generation: 2n,
          last_error: 'LeaseExpired',
        });

        gate.resolve();
        await aRun;
        expect(await jobRow(id)).toEqual(dead);
        expect(entriesWith('Job is dead')[0]).toMatchObject({ level: 'error', jobId: id });
      } finally {
        gate.resolve();
      }
    },
    TIMEOUT_MS,
  );

  it(
    'stops claiming on shutdown and waits for the job in flight before closing',
    async () => {
      const first = await enqueueTestJob(observer);
      const events: string[] = [];
      const entered = deferred();
      const gate = deferred();
      const handler = new TestHandler(async () => {
        entered.resolve();
        await gate.promise;
        events.push('handler finished');
      });
      const { module: moduleRef, runner } = await startRunner('runner-a', handler);
      const stopCalled = deferred();
      const stop = runner.stop.bind(runner);
      runner.stop = () => {
        const stopping = stop();
        stopCalled.resolve();
        return stopping;
      };

      runner.start();
      await entered.promise;
      const second = await enqueueTestJob(observer);

      opened.splice(opened.indexOf(moduleRef), 1);
      const closing = moduleRef.close().then(() => events.push('closed'));
      await stopCalled.promise;
      events.push('released');
      gate.resolve();
      await closing;

      expect(events).toEqual(['released', 'handler finished', 'closed']);
      expect(await jobRow(first)).toMatchObject({ status: 'SUCCEEDED' });
      expect(await jobRow(second)).toMatchObject({ status: 'PENDING', attempts: 0 });
      expect(handler.calls.map((c) => c.id)).toEqual([first]);
      expect(entriesWith('Job runner stopped')).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'leaves a job RUNNING and logs it when shutdown times out, releasing nothing',
    async () => {
      const id = await enqueueTestJob(observer);
      const entered = deferred();
      const never = deferred();
      const handler = new TestHandler(async () => {
        entered.resolve();
        await never.promise;
      });
      const short = { ...TUNING, jobRunner: { ...TUNING.jobRunner, shutdownTimeoutMs: 100 } };
      const { module: moduleRef, runner } = await startRunner('runner-a', handler, short);
      try {
        runner.start();
        await entered.promise;

        opened.splice(opened.indexOf(moduleRef), 1);
        await moduleRef.close();

        expect(await jobRow(id)).toMatchObject({ status: 'RUNNING', lease_owner: runner.workerId });
        const timedOut = entriesWith(
          'Shutdown timed out with jobs in flight; they stay RUNNING until their lease expires',
        );
        expect(timedOut).toHaveLength(1);
        expect(timedOut[0]).toMatchObject({ level: 'warn', jobIds: [id] });
      } finally {
        never.resolve();
        // Let the released job finish before the next test empties the database.
        await runner.stop();
      }
    },
    TIMEOUT_MS,
  );
});
