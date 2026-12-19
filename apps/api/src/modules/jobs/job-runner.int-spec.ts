// The job queue and the worker's job runner on real PostgreSQL, with fake handlers.
//
// No test waits on a clock. Leases and due times move by an UPDATE in database time; a handler
// is a promise the test settles; the runner's waits (idle poll, drain limit, handler time limit)
// go through an injected `delay` the test resolves; "the result is recorded" is taken from the
// captured log line, which the runner writes after its UPDATE returned; and the claim is held
// with the test barrier, with the proof read from pg_stat_activity and pg_locks (§9.2).
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  backendActivity,
  backendPid,
  installBarrier,
  waitUntilBlocked,
  type Barrier,
} from '../../../test/support/barrier';
import { connectTestDatabase, type TestDatabase } from '../../../test/integration/database';
import { mailpitSmtpUrl, messagesTo } from '../../../test/support/mailpit';
import { AppConfig, parseEnvironment } from '../../common/config/config.module';
import { CONFIGURED_VALUES } from '../../common/config/configured-values';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import {
  WORKER_READINESS_OPTIONS,
  type WorkerReadinessOptions,
  type WorkerReadinessState,
} from '../../common/health/worker-readiness';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger, createJsonLogger, WORKER_SERVICE } from '../../common/logging/logger.module';
import { deriveEmailedToken } from '../../common/tokens/emailed-tokens';
import { PrismaClient, type Prisma } from '../../generated/prisma/client';
import { WorkerModule } from '../../worker.module';
import { issueAuthToken } from '../identity/auth-tokens';
import {
  authEmailJob,
  enqueueJob,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  type EnqueueJobInput,
} from './job-queue';
import {
  backoffSeconds,
  JOB_HANDLERS,
  JOB_RUNNER_DEFAULTS,
  JOB_RUNNER_OPTIONS,
  JobRunner,
  type ClaimedJob,
  type JobHandler,
  type JobHandlers,
  type JobResult,
  type JobRunnerOptions,
} from './job-runner';

const { idlePollMs: IDLE, drainMs: DRAIN, handlerTimeoutMs: TIME_LIMIT } = JOB_RUNNER_DEFAULTS;
const SUCCEEDED: JobResult = { outcome: 'succeeded' };
/** Text of a thrown error: it must never reach a log line or the table. */
const ERROR_TEXT = 'fake-error-text-that-must-not-leak';

let db: TestDatabase;
let prisma: PrismaClient;
let barrier: Barrier | undefined;
/** Every log capture of the current test, checked for leaks after it. */
let captures: Capture[] = [];
/** Payload values and error text of the current test. */
let leakTerms: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  db = await connectTestDatabase();
  prisma = db.prisma;
});

afterAll(async () => {
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
  captures = [];
  leakTerms = [ERROR_TEXT];
});

afterEach(async () => {
  barrier?.restore();
  barrier = undefined;
  jest.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const logged = captures.map((capture) => capture.text()).join('');
  expect(leakTerms.filter((term) => logged.includes(term))).toEqual([]);
});

/** A list a test can wait on: `until` resolves as soon as `done` holds, with no polling. */
class Watched<T> {
  readonly items: T[] = [];
  private waiters: { done: (items: T[]) => boolean; resolve: () => void }[] = [];

  add(item: T): void {
    this.items.push(item);
    this.waiters = this.waiters.filter((waiter) => {
      if (!waiter.done(this.items)) return true;
      waiter.resolve();
      return false;
    });
  }

  until(done: (items: T[]) => boolean): Promise<void> {
    if (done(this.items)) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.waiters.push({
      done,
      resolve: () => {
        resolve(undefined);
      },
    });
    return promise.then(() => undefined);
  }
}

type LogLine = Record<string, unknown>;

interface Capture {
  readonly logger: ApiLogger;
  text(): string;
  events(event: string): LogLine[];
  /** Resolves once `count` lines of `event` were written. */
  logged(event: string, count?: number): Promise<void>;
}

function capture(): Capture {
  const raw: string[] = [];
  const lines = new Watched<LogLine>();
  const logger = new ApiLogger(
    createJsonLogger(
      {
        write: (line: string) => {
          raw.push(line);
          lines.add(JSON.parse(line) as LogLine);
        },
      },
      WORKER_SERVICE,
    ),
  );
  const events = (event: string): LogLine[] => lines.items.filter((line) => line.event === event);
  const created: Capture = {
    logger,
    text: () => raw.join(''),
    events,
    logged: (event, count = 1) => lines.until(() => events(event).length >= count),
  };
  captures.push(created);
  return created;
}

/** The runner's `delay`, in the test's hands: a wait ends when the test fires it. */
class Delays {
  private readonly calls = new Watched<{ ms: number; resolve: () => void; fired: boolean }>();

  readonly delay: JobRunnerOptions['delay'] = (ms, signal) => {
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    signal.addEventListener('abort', () => {
      reject(new Error('aborted'));
    });
    this.calls.add({
      ms,
      resolve: () => {
        resolve(undefined);
      },
      fired: false,
    });
    return promise.then(() => undefined);
  };

  count(ms: number): number {
    return this.calls.items.filter((call) => call.ms === ms).length;
  }

  /** Resolves once the runner asked `count` times for a wait of `ms`. */
  requested(ms: number, count = 1): Promise<void> {
    return this.calls.until(() => this.count(ms) >= count);
  }

  /** Ends the oldest wait of `ms` that is still open. */
  fire(ms: number): void {
    const call = this.calls.items.find((candidate) => candidate.ms === ms && !candidate.fired);
    if (call === undefined) throw new Error(`No open wait of ${String(ms)} ms.`);
    call.fired = true;
    call.resolve();
  }
}

/** A handler whose runs the test settles, one per job ID. */
function controlled(): {
  readonly handler: JobHandler;
  readonly calls: ClaimedJob[];
  started(id: string): Promise<ClaimedJob>;
  finish(id: string, result?: JobResult): void;
} {
  const calls: ClaimedJob[] = [];
  const arrivals = new Map<string, PromiseWithResolvers<ClaimedJob>>();
  const results = new Map<string, PromiseWithResolvers<JobResult>>();
  const entry = <T>(map: Map<string, PromiseWithResolvers<T>>, id: string) => {
    const existing = map.get(id);
    if (existing !== undefined) return existing;
    const created = Promise.withResolvers<T>();
    map.set(id, created);
    return created;
  };
  return {
    calls,
    handler: (job) => {
      calls.push(job);
      entry(arrivals, job.id).resolve(job);
      return entry(results, job.id).promise;
    },
    started: (id) => entry(arrivals, id).promise,
    finish: (id, result = SUCCEEDED) => {
      entry(results, id).resolve(result);
    },
  };
}

/** A handler that answers at once with the next of `results` (the last one repeats). */
function answering(...results: JobResult[]): { handler: JobHandler; calls: ClaimedJob[] } {
  const calls: ClaimedJob[] = [];
  return {
    calls,
    handler: (job) => {
      calls.push(job);
      return Promise.resolve(results[Math.min(calls.length, results.length) - 1] ?? SUCCEEDED);
    },
  };
}

interface TestRunner {
  readonly runner: JobRunner;
  readonly log: Capture;
  readonly delays: Delays;
  /** What the runner's readiness reports; a test changes it. */
  readiness: WorkerReadinessState;
}

function createRunner(
  handlers: JobHandlers,
  options: Partial<JobRunnerOptions> = {},
  client: PrismaClient = prisma,
): TestRunner {
  const log = capture();
  const delays = new Delays();
  const created: TestRunner = {
    log,
    delays,
    readiness: 'ready',
    runner: new JobRunner(client, { current: () => created.readiness }, handlers, {
      ...JOB_RUNNER_DEFAULTS,
      logger: log.logger,
      delay: delays.delay,
      ...options,
    }),
  };
  return created;
}

function inTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return runInTransaction(prisma, ({ tx }) => work(tx), { label: 'test.jobs' });
}

/** Enqueues a due job through the queue function, in a committed transaction. */
async function addJob(overrides: Partial<EnqueueJobInput> = {}): Promise<string> {
  const subjectId = uuidv7();
  leakTerms.push(subjectId);
  const { id } = await inTransaction((tx) =>
    enqueueJob(tx, {
      type: 'SEND_EMAIL',
      payload: { subjectId },
      idempotencyKey: `test:${uuidv7()}`,
      maxAttempts: 3,
      ...overrides,
    }),
  );
  return id;
}

interface JobRow {
  status: string;
  attempts: number;
  generation: number;
  leaseOwner: string | null;
  /** Seconds from the database's now() to the lease expiry. */
  leaseSeconds: number | null;
  lastError: string | null;
  /** completed_at is set and not in the future, in database time. */
  completed: boolean;
  /** Seconds from the database's now() to run_after. */
  runAfterSeconds: number;
}

/** The committed row, read on another connection, with every time compared in the database. */
async function job(id: string): Promise<JobRow> {
  const [row] = await prisma.$queryRaw<JobRow[]>`
    SELECT status::text AS status, attempts, lease_generation::integer AS generation,
           lease_owner AS "leaseOwner",
           EXTRACT(EPOCH FROM lease_expires_at - now())::float8 AS "leaseSeconds",
           last_error AS "lastError",
           completed_at IS NOT NULL AND completed_at <= now() AS completed,
           EXTRACT(EPOCH FROM run_after - now())::float8 AS "runAfterSeconds"
      FROM jobs WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No such job.');
  return row;
}

const UNTOUCHED = { status: 'PENDING', attempts: 0, generation: 0, leaseOwner: null };

async function expireLease(id: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`;
}

/** Moves run_after to `seconds` from the database's now() (negative: already due). */
async function setRunAfter(id: string, seconds: number): Promise<void> {
  await prisma.$executeRaw`
    UPDATE jobs SET run_after = now() + ${seconds}::integer * interval '1 second'
     WHERE id = ${id}::uuid`;
}

/**
 * Leaves the job as a worker that died during run `attempts` left it: RUNNING, with a lease
 * that expired `secondsAgo` in database time.
 */
async function abandon(id: string, attempts: number, secondsAgo = 1): Promise<void> {
  await prisma.$executeRaw`
    UPDATE jobs SET status = 'RUNNING', attempts = ${attempts}::integer,
           lease_generation = ${attempts}::integer, lease_owner = 'dead-worker',
           lease_expires_at = now() - ${secondsAgo}::integer * interval '1 second'
     WHERE id = ${id}::uuid`;
}

/** The backends of this test database that sit in an open transaction. */
async function idleInTransaction(): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ pid: number }[]>`
    SELECT pid FROM pg_stat_activity
     WHERE datname = current_database() AND state = 'idle in transaction' ORDER BY pid`;
  return rows.map((row) => row.pid);
}

describe('enqueueJob', () => {
  it('creates the job only when the transaction commits', async () => {
    const subjectId = uuidv7();
    leakTerms.push(subjectId);
    const input: EnqueueJobInput = {
      type: 'SEND_EMAIL',
      payload: { subjectId },
      idempotencyKey: `test:${uuidv7()}`,
      maxAttempts: 4,
    };

    await expect(
      inTransaction(async (tx) => {
        await enqueueJob(tx, input);
        throw new Error('rolled back on purpose');
      }),
    ).rejects.toThrow('rolled back on purpose');
    expect(await prisma.job.count()).toBe(0);

    const { result, transactionTime } = await inTransaction(async (tx) => {
      const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
      return { result: await enqueueJob(tx, input), transactionTime: clock?.now };
    });

    expect(result.created).toBe(true);
    const stored = await prisma.job.findUniqueOrThrow({ where: { id: result.id } });
    expect(stored).toMatchObject({
      type: 'SEND_EMAIL',
      payload: { subjectId },
      status: 'PENDING',
      idempotencyKey: input.idempotencyKey,
      attempts: 0,
      maxAttempts: 4,
      leaseOwner: null,
      leaseGeneration: 0n,
      leaseExpiresAt: null,
      lastError: null,
      completedAt: null,
    });
    // Database time: the transaction's own now(), not a clock of this process.
    expect(stored.runAfter).toEqual(transactionTime);
  });

  it('keeps the existing job when the idempotency key is used again', async () => {
    const idempotencyKey = `test:${uuidv7()}`;
    const first = await inTransaction((tx) =>
      enqueueJob(tx, { type: 'SEND_EMAIL', payload: {}, idempotencyKey, maxAttempts: 2 }),
    );
    const second = await inTransaction((tx) =>
      enqueueJob(tx, { type: 'PURGE_CARD', payload: {}, idempotencyKey, maxAttempts: 9 }),
    );

    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
    expect(await prisma.job.findMany()).toMatchObject([
      { id: first.id, type: 'SEND_EMAIL', maxAttempts: 2 },
    ]);
  });

  it.each<[string, boolean]>([
    ['commits: the second call keeps the first job', true],
    ['rolls back: the second call creates its own job', false],
  ])('two open transactions use one idempotency key and the first %s', async (_name, commits) => {
    const idempotencyKey = `test:${uuidv7()}`;
    const [subjectA, subjectB] = [uuidv7(), uuidv7()];
    const aMayEnd = Promise.withResolvers<undefined>();
    const aHolds = Promise.withResolvers<{ id: string; pid: number }>();
    const bPid = Promise.withResolvers<number>();

    // A inserts its job and stays open until the test lets it end.
    const a = inTransaction(async (tx) => {
      const { id } = await enqueueJob(tx, {
        type: 'SEND_EMAIL',
        payload: { subjectId: subjectA },
        idempotencyKey,
        maxAttempts: 2,
      });
      aHolds.resolve({ id, pid: await backendPid(tx) });
      await aMayEnd.promise;
      if (!commits) throw new Error('rolled back on purpose');
    }).catch((error: unknown) => error);
    const first = await aHolds.promise;

    const b = inTransaction(async (tx) => {
      bPid.resolve(await backendPid(tx));
      return enqueueJob(tx, {
        type: 'PURGE_CARD',
        payload: { subjectId: subjectB },
        idempotencyKey,
        maxAttempts: 9,
      });
    });
    try {
      // From PostgreSQL: B's INSERT waits for A's transaction, which holds the key.
      const waiting = await waitUntilBlocked(prisma, await bPid.promise);
      expect(waiting.blockingPids).toEqual([first.pid]);
    } finally {
      aMayEnd.resolve(undefined);
    }
    const [aError, second] = await Promise.all([a, b]);

    expect(aError === undefined).toBe(commits);
    // A committed: its job is kept as it is, the second call's type and payload are not
    // compared. A rolled back: the key was never taken, so B's own job exists.
    const kept = commits
      ? { id: first.id, type: 'SEND_EMAIL', payload: { subjectId: subjectA }, maxAttempts: 2 }
      : { id: second.id, type: 'PURGE_CARD', payload: { subjectId: subjectB }, maxAttempts: 9 };
    expect(second).toEqual({ id: kept.id, created: !commits });
    expect(second.id === first.id).toBe(commits);
    expect(await prisma.job.findMany()).toMatchObject([kept]);
  });

  const valid: EnqueueJobInput = {
    type: 'SEND_EMAIL',
    payload: {},
    idempotencyKey: 'test:fixed-key',
    maxAttempts: 1,
  };

  it.each(['SUCCEEDED', 'DEAD'])(
    'keeps a %s job as it is when its idempotency key is used again',
    async (status) => {
      const idempotencyKey = `test:${uuidv7()}`;
      const id = await addJob({ idempotencyKey });
      await prisma.$executeRaw`
        UPDATE jobs SET status = ${status}::job_status, completed_at = now()
         WHERE id = ${id}::uuid`;
      const finished = await prisma.job.findUniqueOrThrow({ where: { id } });

      const again = await inTransaction((tx) => enqueueJob(tx, { ...valid, idempotencyKey }));

      expect(again).toEqual({ id, created: false });
      expect(await prisma.job.findMany()).toEqual([finished]);
    },
  );

  /** Not a plain object: JSON.stringify stores what toJSON returns, here an email address. */
  class Recipient {
    toJSON(): { to: string } {
      return { to: 'someone@example.test' };
    }
  }

  it.each<[string, Partial<Record<keyof EnqueueJobInput, unknown>>, ErrorConstructor]>([
    [
      'a payload value that is not a UUID',
      { payload: { subject: 'not-an-identifier' } },
      TypeError,
    ],
    [
      'a payload value that is an email address',
      { payload: { to: 'someone@example.test' } },
      TypeError,
    ],
    ['a payload value that looks like a token', { payload: { token: 'A'.repeat(43) } }, TypeError],
    [
      'a payload value that is a link holding a UUID',
      { payload: { link: `https://example.test/verify-email#token=${uuidv7()}` } },
      TypeError,
    ],
    ['a UUID after a space', { payload: { subject: ` ${uuidv7()}` } }, TypeError],
    ['a UUID before a line break', { payload: { subject: `${uuidv7()}\n` } }, TypeError],
    ['a UUID followed by text', { payload: { subject: `${uuidv7()}-fake` } }, TypeError],
    ['a UUID in braces', { payload: { subject: `{${uuidv7()}}` } }, TypeError],
    [
      'a payload key that is an email address',
      { payload: { 'someone@example.test': uuidv7() } },
      TypeError,
    ],
    [
      'a payload key that is a link',
      { payload: { 'https://example.test/verify-email#token=fake': uuidv7() } },
      TypeError,
    ],
    ['a payload key of 41 characters', { payload: { ['k'.repeat(41)]: uuidv7() } }, TypeError],
    ['a nested payload value', { payload: { subject: { id: uuidv7() } } }, TypeError],
    ['a payload that is an array', { payload: [uuidv7()] }, TypeError],
    ['a payload that is null', { payload: null }, TypeError],
    [
      'a payload that is a URL',
      { payload: new URL('https://example.test/reset-password#token=fake') },
      TypeError,
    ],
    ['a payload that is a Date', { payload: new Date(0) }, TypeError],
    ['a payload that is a class instance with toJSON', { payload: new Recipient() }, TypeError],
    ['a payload that is a String object', { payload: Object('') }, TypeError],
    ['an empty idempotency key', { idempotencyKey: '' }, RangeError],
    [
      'an idempotency key above the length limit',
      { idempotencyKey: 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1) },
      RangeError,
    ],
    ['an idempotency key that is a number', { idempotencyKey: 12345 }, RangeError],
    ['an idempotency key that is an array', { idempotencyKey: ['k'] }, RangeError],
    [
      'an idempotency key that is an object with a length',
      { idempotencyKey: { length: 5 } },
      RangeError,
    ],
    ['maxAttempts of zero', { maxAttempts: 0 }, RangeError],
    ['maxAttempts that is not an integer', { maxAttempts: 1.5 }, RangeError],
    ['maxAttempts above the column range', { maxAttempts: 2 ** 31 }, RangeError],
  ])('rejects %s before any SQL', async (_name, change, errorType) => {
    const $queryRaw = jest.fn();
    const tx = { $queryRaw } as unknown as Prisma.TransactionClient;

    await expect(enqueueJob(tx, { ...valid, ...change } as EnqueueJobInput)).rejects.toThrow(
      errorType,
    );
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('accepts the longest idempotency key, the largest maxAttempts and an empty payload', async () => {
    const idempotencyKey = 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH);
    const { id } = await inTransaction((tx) =>
      enqueueJob(tx, { ...valid, idempotencyKey, maxAttempts: 2_147_483_647 }),
    );
    expect(await job(id)).toMatchObject(UNTOUCHED);
    expect(await prisma.job.findUniqueOrThrow({ where: { id } })).toMatchObject({
      idempotencyKey,
      maxAttempts: 2_147_483_647,
      payload: {},
    });
  });
});

describe('JobRunner: claim and run', () => {
  it('claims a due job, runs its handler and records SUCCEEDED', async () => {
    const id = await addJob({ maxAttempts: 3 });
    const work = controlled();
    const { runner, log } = createRunner({ SEND_EMAIL: work.handler });
    // As text, so the reading is exact to the microsecond when it is sent back below.
    const [beforeClaim] = await prisma.$queryRaw<{ at: string }[]>`
      SELECT clock_timestamp()::text AS at`;

    const run = runner.runOnce();
    const claimed = await work.started(id);

    expect(claimed).toEqual({
      id,
      type: 'SEND_EMAIL',
      payload: { subjectId: expect.any(String) as string },
      attempts: 1,
      maxAttempts: 3,
      leaseGeneration: 1n,
    });
    expect(await job(id)).toMatchObject({
      status: 'RUNNING',
      attempts: 1,
      generation: 1,
      leaseOwner: runner.leaseOwner,
      completed: false,
    });
    // The lease ends 60 s after the claim, in database time: the claim ran between the reading
    // above and this one.
    const [lease] = await prisma.$queryRaw<{ sixtySeconds: boolean }[]>`
      SELECT lease_expires_at BETWEEN ${beforeClaim?.at}::timestamptz + interval '60 seconds'
                                  AND clock_timestamp() + interval '60 seconds' AS "sixtySeconds"
        FROM jobs WHERE id = ${id}::uuid`;
    expect(lease).toEqual({ sixtySeconds: true });

    work.finish(id);
    expect(await run).toBe(1);

    expect(await job(id)).toMatchObject({
      status: 'SUCCEEDED',
      attempts: 1,
      generation: 1,
      leaseOwner: null,
      leaseSeconds: null,
      lastError: null,
      completed: true,
    });
    expect(log.events('job.succeeded')).toMatchObject([
      { level: 30, service: WORKER_SERVICE, jobId: id, type: 'SEND_EMAIL', attempts: 1 },
    ]);
    // A finished job is never claimed again.
    expect(await runner.runOnce()).toBe(0);
    expect(work.calls).toHaveLength(1);
  });

  it('claims only jobs that are due, have a handler and hold no live lease', async () => {
    const due = await addJob();
    const notDue = await addJob();
    await setRunAfter(notDue, 3600);
    const otherType = await addJob({ type: 'PURGE_CARD' });
    const leased = await addJob();
    await prisma.$executeRaw`
      UPDATE jobs SET status = 'RUNNING', attempts = 1, lease_generation = 1,
             lease_owner = 'live-worker', lease_expires_at = now() + interval '30 seconds'
       WHERE id = ${leased}::uuid`;
    const finished = await addJob();
    await prisma.$executeRaw`
      UPDATE jobs SET status = 'SUCCEEDED', completed_at = now() WHERE id = ${finished}::uuid`;
    const dead = await addJob();
    await prisma.$executeRaw`
      UPDATE jobs SET status = 'DEAD', completed_at = now() WHERE id = ${dead}::uuid`;
    const work = answering(SUCCEEDED);
    const { runner } = createRunner({ SEND_EMAIL: work.handler });

    expect(await runner.runOnce()).toBe(1);

    expect(work.calls.map((call) => call.id)).toEqual([due]);
    expect(await job(notDue)).toMatchObject(UNTOUCHED);
    expect(await job(otherType)).toMatchObject(UNTOUCHED);
    expect(await job(leased)).toMatchObject({
      status: 'RUNNING',
      attempts: 1,
      generation: 1,
      leaseOwner: 'live-worker',
    });
    expect(await job(finished)).toMatchObject({ status: 'SUCCEEDED', attempts: 0, generation: 0 });
    expect(await job(dead)).toMatchObject({ status: 'DEAD', attempts: 0, generation: 0 });
  });

  it('claims at most one batch: expired leases first, then due jobs, oldest first', async () => {
    // Created newest first, so the order claimed is not the order of the IDs.
    const [newest, middle, oldest, reclaimed] = [
      await addJob(),
      await addJob(),
      await addJob(),
      await addJob(),
    ];
    await setRunAfter(newest, -10);
    await setRunAfter(middle, -20);
    await setRunAfter(oldest, -30);
    await abandon(reclaimed, 1);
    const work = controlled();
    const { runner } = createRunner({ SEND_EMAIL: work.handler }, { batchSize: 3 });

    const first = runner.runOnce();
    await Promise.all([reclaimed, oldest, middle].map((id) => work.started(id)));

    expect(work.calls.map((call) => call.id).sort()).toEqual([reclaimed, oldest, middle].sort());
    expect(await job(newest)).toMatchObject(UNTOUCHED);

    for (const id of [reclaimed, oldest, middle]) work.finish(id);
    expect(await first).toBe(3);
    work.finish(newest);
    expect(await runner.runOnce()).toBe(1);
    expect(await job(newest)).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
  });

  it('hands the handler the generation of its own claim, a later one after a reclaim', async () => {
    const id = await addJob({ maxAttempts: 3 });
    const first = answering({ outcome: 'retry', code: 'FAKE_TRANSIENT' });
    await createRunner({ SEND_EMAIL: first.handler }).runner.runOnce();
    await setRunAfter(id, 0);
    const second = answering(SUCCEEDED);

    await createRunner({ SEND_EMAIL: second.handler }).runner.runOnce();

    expect(first.calls.map((call) => call.leaseGeneration)).toEqual([1n]);
    expect(second.calls.map((call) => call.leaseGeneration)).toEqual([2n]);
    expect(await job(id)).toMatchObject({ generation: 2 });
  });

  it.each<[WorkerReadinessState, number]>([
    ['unavailable', 0],
    ['unknown', 0],
    ['degraded', 1],
    ['ready', 1],
  ])('with readiness %s it claims %i job', async (state, expected) => {
    const id = await addJob();
    const work = answering(SUCCEEDED);
    const created = createRunner({ SEND_EMAIL: work.handler });
    created.readiness = state;

    expect(await created.runner.runOnce()).toBe(expected);

    expect(work.calls).toHaveLength(expected);
    if (expected === 0) {
      // The database answers (this read does); only the reported state held the claim back.
      expect(await job(id)).toMatchObject(UNTOUCHED);
      created.readiness = 'ready';
      expect(await created.runner.runOnce()).toBe(1);
    }
    expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', attempts: 1, generation: 1 });
  });

  it.each([
    ['CLEAN_UPLOAD_ATTEMPT', { uploadAttemptId: uuidv7(), cardId: uuidv7() }],
    ['CLEAN_RETAINED_FILE', { attachmentId: uuidv7(), cardId: uuidv7() }],
    ['PURGE_CARD', { cardId: uuidv7() }],
    ['CHECK_DELETION_JOURNAL', {}],
  ] as const)(
    'with readiness degraded it claims no %s job, which needs storage, so a storage outage uses up none of its attempts',
    async (type, payload) => {
      const cleanup = await addJob({ type, payload });
      const work = answering(SUCCEEDED);
      const created = createRunner({ [type]: work.handler });
      created.readiness = 'degraded';

      expect(await created.runner.runOnce()).toBe(0);
      expect(work.calls).toEqual([]);
      expect(await job(cleanup)).toMatchObject(UNTOUCHED);

      created.readiness = 'ready';
      expect(await created.runner.runOnce()).toBe(1);
      expect(await job(cleanup)).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
    },
  );

  it('claims nothing and sends no query without handlers', async () => {
    const id = await addJob();
    // A client that cannot connect: a claim attempt would fail and be logged.
    const { client } = await unreachableDatabase();
    const { runner, log } = createRunner({}, {}, client);

    expect(await runner.runOnce()).toBe(0);

    expect(log.events('job.claim_failed')).toEqual([]);
    expect(await job(id)).toMatchObject(UNTOUCHED);
  });
});

describe('JobRunner: concurrent runners', () => {
  it('skip locked: B claims past the job A holds, without waiting', async () => {
    const [second, first] = [await addJob(), await addJob()];
    await setRunAfter(first, -20);
    await setRunAfter(second, -10);
    const [workA, workB] = [answering(SUCCEEDED), answering(SUCCEEDED)];
    const a = createRunner({ SEND_EMAIL: workA.handler }, { batchSize: 1 });
    const b = createRunner({ SEND_EMAIL: workB.handler });
    barrier = installBarrier();
    // Both claims use the label jobs.claim; checkpoints with one match catch successive events
    // in the order they were created, and the test starts A's claim before B's.
    const aHolds = barrier.checkpoint('A holds its claim', 'beforeCommit', { label: 'jobs.claim' });
    const bHolds = barrier.checkpoint('B holds its claim', 'beforeCommit', { label: 'jobs.claim' });

    const runA = a.runner.runOnce();
    await aHolds.reached; // A locked and updated the first job, and is paused before COMMIT
    const [pidA, ...othersA] = await idleInTransaction();
    expect(othersA).toEqual([]);
    if (pidA === undefined) throw new Error('No backend holds a transaction.');

    const runB = b.runner.runOnce();
    // B's claim statement returned while A still holds its row lock: B is paused before its
    // own COMMIT, so its backend can be inspected.
    await bHolds.reached;
    const pidB = (await idleInTransaction()).find((pid) => pid !== pidA);
    if (pidB === undefined) throw new Error('B holds no transaction.');

    // A's row lock, from PostgreSQL: the committed version of the first job carries A's
    // transaction ID as its locker (xmax), A holds that transaction ID and its table locks.
    const [locker] = await prisma.$queryRaw<{ xmax: string; status: string }[]>`
      SELECT xmax::text AS xmax, status::text AS status FROM jobs WHERE id = ${first}::uuid`;
    const locksA = await prisma.$queryRaw<{ lock: string; xid: string | null }[]>`
      SELECT l.locktype || ':' || l.mode AS lock, l.transactionid::text AS xid
        FROM pg_locks l
       WHERE l.pid = ${pidA} AND l.granted
         AND (l.locktype = 'transactionid'
              OR (l.locktype = 'relation' AND l.relation = 'jobs'::regclass))
       ORDER BY 1`;
    expect(locksA.map((lock) => lock.lock)).toEqual([
      'relation:RowExclusiveLock',
      'relation:RowShareLock',
      'transactionid:ExclusiveLock',
    ]);
    expect(locker).toEqual({ xmax: locksA[2]?.xid, status: 'PENDING' });
    expect(await backendActivity(prisma, pidA)).toMatchObject({ state: 'idle in transaction' });
    // B is not waiting on anything: no lock wait, no blocker, no ungranted lock.
    const activityB = await backendActivity(prisma, pidB);
    expect(activityB).toMatchObject({
      state: 'idle in transaction',
      blockingPids: [],
      ungrantedLocks: [],
    });
    expect(activityB.waitEventType).not.toBe('Lock');

    bHolds.release();
    expect(await runB).toBe(1);
    // B took the other job and finished it while A's claim is still uncommitted.
    expect(workB.calls.map((call) => call.id)).toEqual([second]);
    expect(await job(second)).toMatchObject({ status: 'SUCCEEDED', attempts: 1, generation: 1 });
    expect(await job(first)).toMatchObject(UNTOUCHED);
    expect(aHolds.isReleased).toBe(false);

    aHolds.release();
    expect(await runA).toBe(1);
    expect(workA.calls.map((call) => call.id)).toEqual([first]);
    expect(await job(first)).toMatchObject({ status: 'SUCCEEDED', attempts: 1, generation: 1 });
  });

  it('skip locked holds for expired leases: B does not wait for the jobs A is reclaiming', async () => {
    const [retryable, exhausted] = [
      await addJob({ maxAttempts: 3 }),
      await addJob({ maxAttempts: 1 }),
    ];
    await abandon(retryable, 1);
    await abandon(exhausted, 1);
    const [workA, workB] = [answering(SUCCEEDED), answering(SUCCEEDED)];
    const a = createRunner({ SEND_EMAIL: workA.handler });
    const b = createRunner({ SEND_EMAIL: workB.handler });
    barrier = installBarrier();
    const aHolds = barrier.checkpoint('A holds its claim', 'beforeCommit', { label: 'jobs.claim' });
    const bHolds = barrier.checkpoint('B holds its claim', 'beforeCommit', { label: 'jobs.claim' });

    const runA = a.runner.runOnce();
    await aHolds.reached; // A locked and updated both jobs, and is paused before COMMIT
    const [pidA, ...othersA] = await idleInTransaction();
    expect(othersA).toEqual([]);

    const runB = b.runner.runOnce();
    // B's claim statement returned while A still holds both row locks: B is paused before its
    // own COMMIT, so its backend can be inspected.
    await bHolds.reached;
    const pidB = (await idleInTransaction()).find((pid) => pid !== pidA);
    if (pidB === undefined) throw new Error('B holds no transaction.');
    const activityB = await backendActivity(prisma, pidB);
    expect(activityB).toMatchObject({
      state: 'idle in transaction',
      blockingPids: [],
      ungrantedLocks: [],
    });
    expect(activityB.waitEventType).not.toBe('Lock');

    bHolds.release();
    expect(await runB).toBe(0);
    expect(aHolds.isReleased).toBe(false);
    aHolds.release();
    expect(await runA).toBe(2);

    // Each job was reclaimed once: one run, one new generation, and one error line in all.
    expect(workA.calls.map((call) => call.id)).toEqual([retryable]);
    expect(workB.calls).toEqual([]);
    expect(await job(retryable)).toMatchObject({ status: 'SUCCEEDED', attempts: 2, generation: 2 });
    expect(await job(exhausted)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      generation: 2,
      lastError: 'LEASE_EXPIRED',
    });
    expect([...a.log.events('job.dead'), ...b.log.events('job.dead')]).toHaveLength(1);
  });

  it('fencing: a runner whose lease was reclaimed records nothing', async () => {
    const id = await addJob();
    const [workA, workB] = [controlled(), controlled()];
    const a = createRunner({ SEND_EMAIL: workA.handler });
    const b = createRunner({ SEND_EMAIL: workB.handler });

    const runA = a.runner.runOnce();
    await workA.started(id);
    expect(await job(id)).toMatchObject({ generation: 1, leaseOwner: a.runner.leaseOwner });

    await expireLease(id);
    const runB = b.runner.runOnce();
    expect(await workB.started(id)).toMatchObject({ attempts: 2 });
    const reclaimed = {
      status: 'RUNNING',
      attempts: 2,
      generation: 2,
      leaseOwner: b.runner.leaseOwner,
      completed: false,
    };
    expect(await job(id)).toMatchObject(reclaimed);

    // A finishes late: its completion carries generation 1 and updates no row.
    workA.finish(id);
    expect(await runA).toBe(1);
    expect(await job(id)).toMatchObject(reclaimed);
    expect(a.log.events('job.succeeded')).toEqual([]);
    expect(a.log.events('job.lease_lost')).toMatchObject([
      {
        level: 40,
        jobId: id,
        type: 'SEND_EMAIL',
        attempts: 1,
        leaseGeneration: '1',
        outcome: 'SUCCEEDED',
      },
    ]);

    workB.finish(id);
    expect(await runB).toBe(1);
    expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', attempts: 2, generation: 2 });
    expect(b.log.events('job.succeeded')).toMatchObject([{ jobId: id, attempts: 2 }]);
  });

  it('fencing holds for a failure as well: the late retry is dropped', async () => {
    const id = await addJob();
    const [workA, workB] = [controlled(), controlled()];
    const a = createRunner({ SEND_EMAIL: workA.handler });
    const b = createRunner({ SEND_EMAIL: workB.handler });

    const runA = a.runner.runOnce();
    await workA.started(id);
    await expireLease(id);
    const runB = b.runner.runOnce();
    await workB.started(id);

    workA.finish(id, { outcome: 'retry', code: 'FAKE_TRANSIENT' });
    await runA;
    expect(await job(id)).toMatchObject({ status: 'RUNNING', generation: 2, lastError: null });
    expect(a.log.events('job.lease_lost')).toMatchObject([{ outcome: 'FAILED_RETRYABLE' }]);

    workB.finish(id);
    await runB;
    expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', lastError: null });
  });
});

describe('JobRunner: crash recovery', () => {
  it('reclaims a RUNNING job whose lease expired and completes it', async () => {
    const id = await addJob({ maxAttempts: 3 });
    await abandon(id, 1);
    const work = answering(SUCCEEDED);
    const { runner } = createRunner({ SEND_EMAIL: work.handler });

    expect(await runner.runOnce()).toBe(1);

    expect(work.calls).toMatchObject([{ id, attempts: 2, maxAttempts: 3 }]);
    expect(await job(id)).toMatchObject({
      status: 'SUCCEEDED',
      attempts: 2,
      generation: 2,
      leaseOwner: null,
      completed: true,
    });
  });

  it('leaves an expired lease of a type without a handler alone, also on its last attempt', async () => {
    const [retryable, exhausted] = [
      await addJob({ type: 'PURGE_CARD', maxAttempts: 3 }),
      await addJob({ type: 'PURGE_CARD', maxAttempts: 2 }),
    ];
    await abandon(retryable, 1);
    await abandon(exhausted, 2);
    const work = answering(SUCCEEDED);
    const { runner, log } = createRunner({ SEND_EMAIL: work.handler });

    expect(await runner.runOnce()).toBe(0);

    expect(work.calls).toEqual([]);
    const left = {
      status: 'RUNNING',
      leaseOwner: 'dead-worker',
      lastError: null,
      completed: false,
    };
    expect(await job(retryable)).toMatchObject({ ...left, attempts: 1, generation: 1 });
    expect(await job(exhausted)).toMatchObject({ ...left, attempts: 2, generation: 2 });
    expect(log.events('job.dead')).toEqual([]);
  });

  it('reclaims the leases that expired first when more expired than fit a batch', async () => {
    // Created in another order than they expired, so the order claimed is not the order of
    // the IDs.
    const [recent, oldest, middle, due] = [
      await addJob(),
      await addJob(),
      await addJob(),
      await addJob(),
    ];
    await abandon(recent, 1, 10);
    await abandon(oldest, 1, 30);
    await abandon(middle, 1, 20);
    await setRunAfter(due, -3600);
    const work = answering(SUCCEEDED);
    const { runner } = createRunner({ SEND_EMAIL: work.handler }, { batchSize: 2 });

    expect(await runner.runOnce()).toBe(2);

    expect(work.calls.map((call) => call.id).sort()).toEqual([oldest, middle].sort());
    expect(await job(recent)).toMatchObject({
      status: 'RUNNING',
      attempts: 1,
      generation: 1,
      leaseOwner: 'dead-worker',
    });
    // Expired leases filled the batch, so no due job was taken, however long it has been due.
    expect(await job(due)).toMatchObject(UNTOUCHED);
  });

  it('ends a job whose lease expired on its last attempt as DEAD, without running it', async () => {
    const id = await addJob({ maxAttempts: 1 });
    const [workA, workB] = [controlled(), answering(SUCCEEDED)];
    const a = createRunner({ SEND_EMAIL: workA.handler });
    const b = createRunner({ SEND_EMAIL: workB.handler });
    const runA = a.runner.runOnce();
    await workA.started(id);
    await expireLease(id);

    expect(await b.runner.runOnce()).toBe(1);

    expect(workB.calls).toEqual([]);
    const dead = {
      status: 'DEAD',
      attempts: 1,
      generation: 2,
      leaseOwner: null,
      leaseSeconds: null,
      lastError: 'LEASE_EXPIRED',
      completed: true,
    };
    expect(await job(id)).toMatchObject(dead);
    expect(b.log.events('job.dead')).toMatchObject([
      {
        level: 50,
        jobId: id,
        type: 'SEND_EMAIL',
        attempts: 1,
        maxAttempts: 1,
        code: 'LEASE_EXPIRED',
      },
    ]);

    // The stalled runner comes back: the generation moved on, so it records nothing.
    workA.finish(id);
    await runA;
    expect(await job(id)).toMatchObject(dead);
    expect(a.log.events('job.lease_lost')).toHaveLength(1);
    expect(await b.runner.runOnce()).toBe(0);
  });
});

describe('JobRunner: failures', () => {
  it('retries after a growing wait in database time and ends as DEAD after maxAttempts', async () => {
    const id = await addJob({ maxAttempts: 3 });
    const work = answering({ outcome: 'retry', code: 'FAKE_TRANSIENT' });
    const { runner, log } = createRunner({ SEND_EMAIL: work.handler });

    expect(await runner.runOnce()).toBe(1);
    const first = await job(id);
    expect(first).toMatchObject({
      status: 'FAILED_RETRYABLE',
      attempts: 1,
      generation: 1,
      leaseOwner: null,
      leaseSeconds: null,
      lastError: 'FAKE_TRANSIENT',
      completed: false,
    });
    // 30 s after the failure, measured from the database's own clock.
    expect(first.runAfterSeconds).toBeGreaterThan(0);
    expect(first.runAfterSeconds).toBeLessThanOrEqual(30);
    expect(log.events('job.retry')).toMatchObject([
      { level: 40, jobId: id, attempts: 1, maxAttempts: 3, code: 'FAKE_TRANSIENT' },
    ]);
    // Not due yet, so it is not claimed.
    expect(await runner.runOnce()).toBe(0);

    await setRunAfter(id, 0);
    expect(await runner.runOnce()).toBe(1);
    const second = await job(id);
    expect(second).toMatchObject({ status: 'FAILED_RETRYABLE', attempts: 2, generation: 2 });
    // The wait doubled: between 30 s and 60 s from now.
    expect(second.runAfterSeconds).toBeGreaterThan(30);
    expect(second.runAfterSeconds).toBeLessThanOrEqual(60);
    expect(log.events('job.dead')).toEqual([]);

    await setRunAfter(id, 0);
    expect(await runner.runOnce()).toBe(1);
    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      attempts: 3,
      generation: 3,
      leaseOwner: null,
      leaseSeconds: null,
      lastError: 'FAKE_TRANSIENT',
      completed: true,
    });
    expect(work.calls.map((call) => call.attempts)).toEqual([1, 2, 3]);
    // Exactly one error line for the job, and no other error line at all.
    expect(log.events('job.dead')).toMatchObject([
      {
        level: 50,
        jobId: id,
        type: 'SEND_EMAIL',
        attempts: 3,
        maxAttempts: 3,
        code: 'FAKE_TRANSIENT',
      },
    ]);
    expect(
      log
        .text()
        .split('\n')
        .filter((line) => line.includes('"level":50')),
    ).toHaveLength(1);
    expect(log.events('job.retry')).toHaveLength(2);

    await setRunAfter(id, 0);
    expect(await runner.runOnce()).toBe(0);
  });

  it('runs a retry no earlier than its runAfter when that is later than the backoff', async () => {
    const id = await addJob({ maxAttempts: 3 });
    const later = new Date(Date.now() + 600_000);
    const work = answering({ outcome: 'retry', code: 'FAKE_WAIT', runAfter: later });
    const { runner } = createRunner({ SEND_EMAIL: work.handler });

    await runner.runOnce();

    const waiting = await job(id);
    expect(waiting).toMatchObject({ status: 'FAILED_RETRYABLE', lastError: 'FAKE_WAIT' });
    // Exactly the handler's time, not the 30 s of the backoff. Compared as stored, not as a
    // distance from the database's now(): `later` comes from this process's clock, and the
    // database's clock may lag it by a few milliseconds.
    const [stored] = await prisma.$queryRaw<{ equal: boolean }[]>`
      SELECT run_after = ${later}::timestamptz AS equal FROM jobs WHERE id = ${id}::uuid`;
    expect(stored?.equal).toBe(true);
  });

  it.each([
    ['an earlier time than the backoff gives', (now: Date) => new Date(now.getTime() - 3_600_000)],
    [
      'a time that is ahead but before the backoff ends',
      (now: Date) => new Date(now.getTime() + 1_000),
    ],
    ['a date that is not valid', () => new Date(Number.NaN)],
  ])('keeps the backoff when runAfter is %s', async (_case, runAfter) => {
    const id = await addJob({ maxAttempts: 3 });
    // From the database's clock, which the backoff is measured on: this process's clock may
    // differ from it.
    const [clock] = await prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    const work = answering({
      outcome: 'retry',
      code: 'FAKE_WAIT',
      runAfter: runAfter(clock?.now ?? new Date(Number.NaN)),
    });
    const { runner } = createRunner({ SEND_EMAIL: work.handler });

    await runner.runOnce();

    const waiting = await job(id);
    expect(waiting.runAfterSeconds).toBeGreaterThan(25);
    expect(waiting.runAfterSeconds).toBeLessThanOrEqual(30);
  });

  it('ends a job as DEAD on its last attempt although the handler asked for a later run', async () => {
    const id = await addJob({ maxAttempts: 1 });
    const work = answering({
      outcome: 'retry',
      code: 'FAKE_WAIT',
      runAfter: new Date(Date.now() + 600_000),
    });
    const { runner } = createRunner({ SEND_EMAIL: work.handler });

    await runner.runOnce();

    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      lastError: 'FAKE_WAIT',
      completed: true,
    });
  });

  it('a retry that later succeeds keeps the last failure code', async () => {
    const id = await addJob();
    const work = answering({ outcome: 'retry', code: 'FAKE_TRANSIENT' }, SUCCEEDED);
    const { runner } = createRunner({ SEND_EMAIL: work.handler });

    await runner.runOnce();
    await setRunAfter(id, 0);
    await runner.runOnce();

    expect(await job(id)).toMatchObject({
      status: 'SUCCEEDED',
      attempts: 2,
      lastError: 'FAKE_TRANSIENT',
      completed: true,
    });
  });

  it('ends a job as DEAD at once when the handler reports a permanent failure', async () => {
    const id = await addJob({ maxAttempts: 5 });
    const work = answering({ outcome: 'dead', code: 'FAKE_PERMANENT' });
    const { runner, log } = createRunner({ SEND_EMAIL: work.handler });

    expect(await runner.runOnce()).toBe(1);

    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      lastError: 'FAKE_PERMANENT',
      completed: true,
    });
    expect(log.events('job.dead')).toMatchObject([
      { level: 50, jobId: id, attempts: 1, maxAttempts: 5, code: 'FAKE_PERMANENT' },
    ]);
    expect(log.events('job.retry')).toEqual([]);
  });

  it.each<[string, JobHandler, string]>([
    ['a handler that rejects', () => Promise.reject(new Error(ERROR_TEXT)), 'FAILED_RETRYABLE'],
    [
      'a handler that throws before returning a promise',
      () => {
        throw new Error(ERROR_TEXT);
      },
      'FAILED_RETRYABLE',
    ],
    [
      'a handler that reports nothing',
      () => Promise.resolve(undefined as unknown as JobResult),
      'FAILED_RETRYABLE',
    ],
    [
      'a retry code that is not a fixed code',
      () => Promise.resolve({ outcome: 'retry', code: ERROR_TEXT }),
      'FAILED_RETRYABLE',
    ],
    [
      'a permanent failure whose code is not a fixed code',
      () => Promise.resolve({ outcome: 'dead', code: ERROR_TEXT }),
      'DEAD',
    ],
  ])('records %s as HANDLER_ERROR', async (_name, handler, status) => {
    const id = await addJob({ maxAttempts: 3 });
    const { runner } = createRunner({ SEND_EMAIL: handler });

    expect(await runner.runOnce()).toBe(1);

    // The error text is in neither the table nor the log (checked after every test).
    expect(await job(id)).toMatchObject({ status, attempts: 1, lastError: 'HANDLER_ERROR' });
    const stored = await prisma.$queryRaw<{ row: string }[]>`SELECT j::text AS row FROM jobs j`;
    expect(stored.filter(({ row }) => row.includes(ERROR_TEXT))).toEqual([]);
  });

  it.each<[string, Error, { errorName: string; errorCode?: string }]>([
    [
      'its class and its code',
      Object.assign(new TypeError(ERROR_TEXT), { code: 'FAKE_CODE' }),
      { errorName: 'TypeError', errorCode: 'FAKE_CODE' },
    ],
    [
      'neither a name nor a code that is not fixed text',
      Object.assign(new Error(ERROR_TEXT), { name: ERROR_TEXT, code: ERROR_TEXT }),
      { errorName: 'unknown' },
    ],
  ])('logs of a handler error %s, never its message', async (_name, error, cause) => {
    const id = await addJob({ maxAttempts: 3 });
    const { runner, log } = createRunner({ SEND_EMAIL: () => Promise.reject(error) });

    expect(await runner.runOnce()).toBe(1);

    // The message is in no log line (checked after every test).
    const [line] = log.events('job.retry');
    expect(line).toMatchObject({ jobId: id, code: 'HANDLER_ERROR', errorName: cause.errorName });
    expect(line?.errorCode).toBe(cause.errorCode);
  });

  // What the driver adapter attaches to a database error: logged only when it is fixed text.
  it.each<[string, { kind: string; originalCode: string }, { dbKind?: string; dbCode?: string }]>([
    [
      'carries a database cause that is fixed text',
      { kind: 'FakeKind', originalCode: '40P01' },
      { dbKind: 'FakeKind', dbCode: '40P01' },
    ],
    [
      'leaves out a database cause that is not fixed text',
      { kind: 'fake kind, not fixed text', originalCode: 'fake-not-a-sqlstate' },
      {},
    ],
  ])('the log line of a handler error %s', async (_name, cause, logged) => {
    const id = await addJob({ maxAttempts: 3 });
    leakTerms.push('fake kind, not fixed text', 'fake-not-a-sqlstate');
    const error = Object.assign(new Error(ERROR_TEXT), { meta: { driverAdapterError: { cause } } });
    const { runner, log } = createRunner({ SEND_EMAIL: () => Promise.reject(error) });

    expect(await runner.runOnce()).toBe(1);

    const [line] = log.events('job.retry');
    expect(line).toMatchObject({ jobId: id, code: 'HANDLER_ERROR' });
    expect(line?.dbKind).toBe(logged.dbKind);
    expect(line?.dbCode).toBe(logged.dbCode);
  });

  it('gives up on a handler at its time limit and ignores what it reports later', async () => {
    const id = await addJob();
    const work = controlled();
    const { runner, log, delays } = createRunner({ SEND_EMAIL: work.handler });

    const run = runner.runOnce();
    await work.started(id);
    await delays.requested(TIME_LIMIT);
    delays.fire(TIME_LIMIT);
    expect(await run).toBe(1);

    const timedOut = { status: 'FAILED_RETRYABLE', attempts: 1, lastError: 'HANDLER_TIMEOUT' };
    expect(await job(id)).toMatchObject(timedOut);

    work.finish(id);
    expect(await job(id)).toMatchObject(timedOut);
    expect(log.events('job.succeeded')).toEqual([]);
  });

  it('logs a result it cannot record and leaves the job leased', async () => {
    const id = await addJob();
    const work = controlled();
    const { runner, log } = createRunner({ SEND_EMAIL: work.handler }, {}, await completionsFail());

    const run = runner.runOnce();
    await work.started(id);
    work.finish(id);
    expect(await run).toBe(1);

    expect(log.events('job.record_failed')).toMatchObject([
      {
        level: 50,
        jobId: id,
        type: 'SEND_EMAIL',
        attempts: 1,
        outcome: 'SUCCEEDED',
        errorName: 'PrismaClientKnownRequestError',
        errorCode: expect.stringMatching(/^P\d{4}$/) as string,
        dbKind: 'DatabaseNotReachable',
      },
    ]);
    expect(await job(id)).toMatchObject({ status: 'RUNNING', attempts: 1, generation: 1 });
  });

  it('logs the SQLSTATE of a claim that PostgreSQL rejects', async () => {
    const id = await addJob();
    // Every transaction of this client is read-only, so PostgreSQL refuses the claim's locks.
    const readOnly = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: db.url,
        options: '-c default_transaction_read_only=on',
      }),
    });
    cleanups.push(() => readOnly.$disconnect());
    const { runner, log } = createRunner(
      { SEND_EMAIL: answering(SUCCEEDED).handler },
      {},
      readOnly,
    );

    expect(await runner.runOnce()).toBe(0);

    // Prisma gives every failed raw query the same code; the SQLSTATE tells them apart.
    expect(log.events('job.claim_failed')).toMatchObject([
      {
        level: 50,
        errorName: 'PrismaClientKnownRequestError',
        errorCode: 'P2010',
        dbKind: 'postgres',
        dbCode: '25006',
      },
    ]);
    expect(await job(id)).toMatchObject(UNTOUCHED);
  });

  it('a result that was not recorded on the last attempt: the job ends as DEAD, not run again', async () => {
    const id = await addJob({ maxAttempts: 1 });
    const work = answering(SUCCEEDED);
    const first = createRunner({ SEND_EMAIL: work.handler }, {}, await completionsFail());
    expect(await first.runner.runOnce()).toBe(1);
    expect(first.log.events('job.record_failed')).toMatchObject([{ jobId: id, attempts: 1 }]);

    await expireLease(id);
    const second = createRunner({ SEND_EMAIL: work.handler });
    expect(await second.runner.runOnce()).toBe(1);

    // The handler succeeded once and is not run again: the lease expired on the last attempt.
    expect(work.calls).toHaveLength(1);
    expect(await job(id)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      generation: 2,
      lastError: 'LEASE_EXPIRED',
      completed: true,
    });
    expect(second.log.events('job.dead')).toMatchObject([
      { jobId: id, attempts: 1, maxAttempts: 1, code: 'LEASE_EXPIRED' },
    ]);
  });
});

describe('JobRunner: poll loop', () => {
  it('claims again at once after a full batch and waits the idle poll otherwise', async () => {
    const ids = [await addJob(), await addJob(), await addJob()];
    const work = answering(SUCCEEDED);
    const { runner, log, delays } = createRunner({ SEND_EMAIL: work.handler }, { batchSize: 2 });

    runner.onApplicationBootstrap();
    cleanups.push(() => runner.onModuleDestroy());
    // The first idle wait comes only after the full batch of two and the batch of one.
    await delays.requested(IDLE);

    expect(work.calls).toHaveLength(3);
    expect(delays.count(IDLE)).toBe(1);
    for (const id of ids) expect(await job(id)).toMatchObject({ status: 'SUCCEEDED' });
    expect(log.events('job.runner_started')).toMatchObject([
      { level: 30, leaseOwner: runner.leaseOwner, types: ['SEND_EMAIL'] },
    ]);

    const later = await addJob();
    delays.fire(IDLE);
    await delays.requested(IDLE, 2);
    expect(await job(later)).toMatchObject({ status: 'SUCCEEDED' });

    // Shutdown with nothing running: no drain wait, and no claim afterwards.
    await runner.onModuleDestroy();
    expect(log.events('job.drain_timeout')).toEqual([]);
    const afterStop = await addJob();
    expect(await runner.runOnce()).toBe(0);
    expect(await job(afterStop)).toMatchObject(UNTOUCHED);
  });

  it('logs a failing claim once per run of failures and keeps polling', async () => {
    const id = await addJob();
    const { client: broken, port } = await unreachableDatabase();
    leakTerms.push(`:${String(port)}`, 'ECONNREFUSED', '127.0.0.1', 'fake-db-password');
    // The runner's client: the unreachable database first, the real one once `healthy` is set.
    let healthy = false;
    const switched = new Proxy(prisma, {
      get: (target, key) => {
        const source = healthy ? target : broken;
        const value: unknown = Reflect.get(source, key);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(source)
          : value;
      },
    });
    const work = answering(SUCCEEDED);
    const { runner, log, delays } = createRunner({ SEND_EMAIL: work.handler }, {}, switched);

    runner.onApplicationBootstrap();
    cleanups.push(() => runner.onModuleDestroy());
    await delays.requested(IDLE);
    delays.fire(IDLE);
    await delays.requested(IDLE, 2);

    // Two claims failed; the loop is still running and wrote one line.
    const failed = log.events('job.claim_failed');
    expect(failed).toMatchObject([
      {
        level: 50,
        errorName: 'PrismaClientKnownRequestError',
        errorCode: expect.stringMatching(/^P\d{4}$/) as string,
        dbKind: 'DatabaseNotReachable',
      },
    ]);
    // No server answered, so there is no SQLSTATE.
    expect(failed[0]?.dbCode).toBeUndefined();
    expect(await job(id)).toMatchObject(UNTOUCHED);

    healthy = true;
    delays.fire(IDLE);
    await delays.requested(IDLE, 3);
    expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });

    // A new run of failures is logged again.
    healthy = false;
    delays.fire(IDLE);
    await delays.requested(IDLE, 4);
    expect(log.events('job.claim_failed')).toHaveLength(2);
  });
});

describe('JobRunner: shutdown', () => {
  it('records a handler that finishes within the drain limit and leaves a slower one RUNNING', async () => {
    const [fast, slow] = [await addJob(), await addJob()];
    const work = controlled();
    const { runner, log, delays } = createRunner({ SEND_EMAIL: work.handler });
    const run = runner.runOnce();
    await Promise.all([work.started(fast), work.started(slow)]);

    let closed = false;
    const closing = runner.onModuleDestroy().then(() => {
      closed = true;
    });
    await delays.requested(DRAIN);

    work.finish(fast);
    await log.logged('job.succeeded');
    expect(await job(fast)).toMatchObject({ status: 'SUCCEEDED', attempts: 1, completed: true });
    // Shutdown is still waiting for the slower handler.
    expect(closed).toBe(false);

    delays.fire(DRAIN);
    await closing;
    expect(log.events('job.drain_timeout')).toMatchObject([{ level: 40, running: 1 }]);
    const leased = {
      status: 'RUNNING',
      attempts: 1,
      generation: 1,
      leaseOwner: runner.leaseOwner,
      completed: false,
    };
    const left = await job(slow);
    expect(left).toMatchObject(leased);
    expect(left.leaseSeconds).toBeGreaterThan(0);

    // The slower handler finishes after the drain limit: its result is dropped, so the job
    // keeps its lease and another runner claims it once the lease expires.
    work.finish(slow);
    expect(await run).toBe(2);
    expect(await job(slow)).toMatchObject(leased);
    expect(log.events('job.succeeded')).toHaveLength(1);

    await expireLease(slow);
    const next = answering(SUCCEEDED);
    expect(await createRunner({ SEND_EMAIL: next.handler }).runner.runOnce()).toBe(1);
    expect(await job(slow)).toMatchObject({ status: 'SUCCEEDED', attempts: 2, generation: 2 });
  });

  it('runs a job whose claim was in flight when shutdown began, and drains it', async () => {
    const id = await addJob();
    const work = controlled();
    const { runner, delays } = createRunner({ SEND_EMAIL: work.handler });
    barrier = installBarrier();
    const claimHeld = barrier.checkpoint('claim in flight', 'beforeCommit', {
      label: 'jobs.claim',
    });

    const run = runner.runOnce();
    await claimHeld.reached;
    const closing = runner.onModuleDestroy();
    await delays.requested(DRAIN);
    claimHeld.release();

    await work.started(id);
    work.finish(id);
    await closing;
    expect(await run).toBe(1);
    expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', attempts: 1, generation: 1 });
  });
});

describe('JobRunner in the worker module', () => {
  let directory = '';

  /** The real WorkerModule on the test database, with the runner's waits and logs captured. */
  async function startWorker(
    handlers?: JobHandlers,
    environment: NodeJS.ProcessEnv = {},
  ): Promise<{ module: TestingModule; log: Capture; delays: Delays }> {
    directory = await fsp.mkdtemp(path.join(tmpdir(), 'workaholyx-jobs-'));
    cleanups.push(() => fsp.rm(directory, { recursive: true, force: true }));
    const log = capture();
    const delays = new Delays();
    const config = new AppConfig(
      parseEnvironment({ ...process.env, DATABASE_URL: db.url, ...environment }),
      CONFIGURED_VALUES,
    );
    const readinessOptions: WorkerReadinessOptions = {
      filePath: path.join(directory, 'worker-ready'),
      intervalMs: 60_000,
      logger: log.logger,
    };
    const runnerOptions: JobRunnerOptions = {
      ...JOB_RUNNER_DEFAULTS,
      logger: log.logger,
      delay: delays.delay,
    };
    const builder = Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(AppConfig)
      .useValue(config)
      .overrideProvider(WORKER_READINESS_OPTIONS)
      .useValue(readinessOptions)
      .overrideProvider(JOB_RUNNER_OPTIONS)
      .useValue(runnerOptions);
    if (handlers !== undefined) builder.overrideProvider(JOB_HANDLERS).useValue(handlers);
    const module = await builder.compile();
    cleanups.push(() => module.close());
    // init() runs the lifecycle hooks: the first readiness check, then the runner's loop.
    await module.init();
    return { module, log, delays };
  }

  it('starts with the worker and records a job that finishes during shutdown', async () => {
    const id = await addJob();
    const work = controlled();
    const { module, log, delays } = await startWorker({ SEND_EMAIL: work.handler });
    expect(module.get(JobRunner).constructor).toBe(JobRunner);

    // The loop claimed the job by itself, after the worker reported ready.
    await work.started(id);
    expect(await job(id)).toMatchObject({ status: 'RUNNING', attempts: 1 });

    const databaseClosed = jest.spyOn(PrismaService.prototype, 'onModuleDestroy');
    const closing = module.close();
    await delays.requested(DRAIN);
    // The runner drains first: while it waits, the worker's database connection is still open.
    expect(databaseClosed).not.toHaveBeenCalled();
    work.finish(id);
    await log.logged('job.succeeded');
    expect(databaseClosed).not.toHaveBeenCalled();
    await closing;

    expect(databaseClosed).toHaveBeenCalledTimes(1);
    expect(log.events('job.record_failed')).toEqual([]);
    expect(log.events('job.succeeded')).toMatchObject([{ jobId: id }]);
    expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', attempts: 1, completed: true });
  });

  it('registers no SEND_EMAIL handler without SMTP_URL: email is off and a SEND_EMAIL job stays PENDING', async () => {
    const id = await addJob();
    // An optional variable written empty counts as absent.
    const { module, log, delays } = await startWorker(undefined, { SMTP_URL: '', MAIL_FROM: '' });

    await delays.requested(IDLE);
    delays.fire(IDLE);
    await delays.requested(IDLE, 2);

    expect(log.events('email.disabled')).toMatchObject([{ level: 40 }]);
    // The window handlers need no SMTP (System Design 4.8.1: the anchor job is a post-commit job),
    // nor do the upload and retained-file cleanups, the purge and the journal check (System Design
    // 5.2, 5.4.2, 5.4.3).
    expect(log.events('job.runner_started')).toMatchObject([
      {
        types: [
          'VERIFY_CHANGE_ANCHOR',
          'FINALIZE_CHANGE_WINDOW',
          'CLEAN_UPLOAD_ATTEMPT',
          'CLEAN_RETAINED_FILE',
          'PURGE_CARD',
          'CHECK_DELETION_JOURNAL',
        ],
      },
    ]);
    expect(await job(id)).toMatchObject(UNTOUCHED);
    await expect(module.close()).resolves.toBeUndefined();
  });

  it('registers the SEND_EMAIL handler when SMTP_URL is set', async () => {
    // A port nothing listens on: the wiring is what is tested, and no job exists to send.
    const { port } = await unreachableDatabase();
    const { module, log, delays } = await startWorker(undefined, {
      SMTP_URL: `smtp://127.0.0.1:${String(port)}`,
      MAIL_FROM: 'no-reply@workaholyx.invalid',
    });

    await delays.requested(IDLE);

    expect(log.events('email.disabled')).toEqual([]);
    expect(log.events('job.runner_started')).toMatchObject([
      {
        types: [
          'VERIFY_CHANGE_ANCHOR',
          'FINALIZE_CHANGE_WINDOW',
          'CLEAN_UPLOAD_ATTEMPT',
          'CLEAN_RETAINED_FILE',
          'PURGE_CARD',
          'CHECK_DELETION_JOURNAL',
          'SEND_EMAIL',
        ],
      },
    ]);
    await expect(module.close()).resolves.toBeUndefined();
  });

  it('sends an email through the SEND_EMAIL handler the worker builds', async () => {
    // SMTP_URL of the environment, which the worker reads: the guard refuses any server but
    // the Compose Mailpit.
    const environment = parseEnvironment(process.env);
    mailpitSmtpUrl(environment.email?.smtpUrl);
    const userId = uuidv7();
    const address = `user-${userId}@example.test`;
    await prisma.$executeRaw`
      INSERT INTO users (id, email, name, updated_at)
      VALUES (${userId}::uuid, ${address}, 'Fake Name', now())`;
    const { tokenId, jobId } = await inTransaction(async (tx) => {
      const issued = await issueAuthToken(
        tx,
        { env: environment, values: CONFIGURED_VALUES },
        userId,
        'PASSWORD_RESET',
      );
      const enqueued = await enqueueJob(tx, authEmailJob(issued.id));
      return { tokenId: issued.id, jobId: enqueued.id };
    });
    const keys = environment.emailedTokenKeys;
    const token = deriveEmailedToken(keys, keys.currentVersion, 'PASSWORD_RESET', tokenId);
    leakTerms.push(address, token);

    const { log } = await startWorker();
    await log.logged('job.succeeded');

    expect(await job(jobId)).toMatchObject({ status: 'SUCCEEDED', attempts: 1, completed: true });
    // The token of the row, which is the one whose verifier the row stores.
    const messages = await messagesTo(address);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toContain(
      `${environment.publicOrigin}/reset-password#token=${token}`,
    );
  });
});

describe('JOB_RUNNER_DEFAULTS', () => {
  it('holds the agreed constants', () => {
    expect(JOB_RUNNER_DEFAULTS).toMatchObject({
      batchSize: 5,
      leaseSeconds: 60,
      idlePollMs: 1_000,
      drainMs: 20_000,
      handlerTimeoutMs: 45_000,
    });
    // A handler is given up on while its lease still holds, and the drain ends inside the
    // 30 s stop grace period.
    const { handlerTimeoutMs, leaseSeconds, drainMs } = JOB_RUNNER_DEFAULTS;
    expect(handlerTimeoutMs).toBeLessThan(leaseSeconds * 1_000);
    expect(drainMs).toBeLessThan(30_000);
  });
});

describe('backoffSeconds', () => {
  it.each([
    [1, 30],
    [2, 60],
    [3, 120],
    [4, 240],
    [5, 480],
    [6, 960],
    [7, 1920],
    [8, 3600],
    [9, 3600],
    [5000, 3600],
  ])('after %i attempts waits %i s', (attempts, seconds) => {
    expect(backoffSeconds(attempts)).toBe(seconds);
  });
});

/** The test's client, except that completions (`$executeRaw`) go to a client that cannot connect. */
async function completionsFail(): Promise<PrismaClient> {
  const { client: broken } = await unreachableDatabase();
  return new Proxy(prisma, {
    get: (target, key) => {
      const source = key === '$executeRaw' ? broken : target;
      const value: unknown = Reflect.get(source, key);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(source)
        : value;
    },
  });
}

/** A Prisma client for a port nothing listens on: every query fails at once. */
async function unreachableDatabase(): Promise<{ client: PrismaClient; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve();
    }),
  );
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  // Obviously fake credentials; nothing answers on this port.
  const client = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: `postgresql://fake-user:fake-db-password@127.0.0.1:${String(port)}/fake`,
    }),
  });
  cleanups.push(() => client.$disconnect());
  return { client, port };
}
