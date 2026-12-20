import { setTimeout as sleep } from 'node:timers/promises';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import { WorkerReadiness } from '../../common/health/worker-readiness';
import { uuidv7 } from '../../common/ids/uuidv7';
import { type ApiLogger, workerLogger } from '../../common/logging/logger.module';
import { Prisma, type JobType, type PrismaClient } from '../../generated/prisma/client';

// The worker's job runner (System Design 4.7 and 4.8.3 "Jobs", ERD Job). It claims due jobs in
// bounded batches in one short transaction, runs their handlers outside any transaction and
// records each result only while it still holds the lease it claimed (lease fencing): a claim
// increments lease_generation, and every completion carries WHERE lease_generation = <claimed>.
// A job is run at least once, never exactly once: a worker that dies after the effect and
// before the record leaves a lease that expires, and the job runs again. The exception is a
// lease that expires on the job's last attempt: the claim ends that job as DEAD without
// running it, also when its handler had succeeded and only the record was lost.

export interface ClaimedJob {
  readonly id: string;
  readonly type: JobType;
  /** As stored. Identifiers only; the handler checks the shape it expects. */
  readonly payload: unknown;
  /** This run included: 1 for the first run. */
  readonly attempts: number;
  readonly maxAttempts: number;
  /**
   * The lease this run holds: the generation its claim set. A handler whose effect cannot be
   * undone commits it in a transaction that checks this value on the job's row, so a run whose
   * lease was reclaimed commits nothing (System Design 4.8.3 "Jobs").
   */
  readonly leaseGeneration: bigint;
}

/**
 * What a handler reports. `retry` runs the job again after the backoff, or ends it as DEAD when
 * this was the last attempt; `runAfter` asks for a later run and never an earlier one than the
 * backoff gives. `dead` ends it now. A code is fixed text matching JOB_ERROR_CODE, never an error
 * message: it is stored in last_error and logged.
 */
export type JobResult =
  | { readonly outcome: 'succeeded' }
  | { readonly outcome: 'retry'; readonly code: string; readonly runAfter?: Date }
  | { readonly outcome: 'dead'; readonly code: string };

/** Runs outside any transaction. A thrown error counts as `retry` with HANDLER_ERROR. */
export type JobHandler = (job: ClaimedJob) => Promise<JobResult>;

/** The runner claims only the job types that have a handler here. */
export type JobHandlers = Readonly<Partial<Record<JobType, JobHandler>>>;

export const JOB_HANDLERS = Symbol('JOB_HANDLERS');
export const JOB_RUNNER_OPTIONS = Symbol('JOB_RUNNER_OPTIONS');

export const JOB_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,39}$/;

/** The job types whose handler needs storage: not claimed while the worker is `degraded`. */
const NEEDS_STORAGE: readonly JobType[] = [
  'CLEAN_UPLOAD_ATTEMPT',
  'CLEAN_RETAINED_FILE',
  'PURGE_CARD',
  'CHECK_DELETION_JOURNAL',
];

/** The runner's own last_error codes; handlers add theirs. */
export const HANDLER_ERROR = 'HANDLER_ERROR';
export const HANDLER_TIMEOUT = 'HANDLER_TIMEOUT';
export const LEASE_EXPIRED = 'LEASE_EXPIRED';

export const JOB_BACKOFF_BASE_SECONDS = 30;
export const JOB_BACKOFF_MAX_SECONDS = 3_600;

/** The wait before the next run, after `attempts` runs: 30 s doubling to 1 h, no jitter. */
export function backoffSeconds(attempts: number): number {
  return Math.min(JOB_BACKOFF_BASE_SECONDS * 2 ** (attempts - 1), JOB_BACKOFF_MAX_SECONDS);
}

export interface JobRunnerOptions {
  /** Jobs per claim. */
  readonly batchSize: number;
  /** A claimed job belongs to its runner this long; there is no renewal. */
  readonly leaseSeconds: number;
  /** The wait before the next claim when the last one did not fill a batch. */
  readonly idlePollMs: number;
  /** How long shutdown waits for running handlers. Below the 30 s stop grace period. */
  readonly drainMs: number;
  /** A handler's time limit. Below the lease, so the result is recorded while the lease holds. */
  readonly handlerTimeoutMs: number;
  readonly logger: ApiLogger;
  /** Resolves after `ms`; rejects when `signal` aborts. */
  readonly delay: (ms: number, signal: AbortSignal) => Promise<void>;
}

// Not System Design 6.2 values and not environment variables. Only tests replace these, through
// the JOB_RUNNER_OPTIONS provider.
export const JOB_RUNNER_DEFAULTS: JobRunnerOptions = Object.freeze({
  batchSize: 5,
  leaseSeconds: 60,
  idlePollMs: 1_000,
  drainMs: 20_000,
  handlerTimeoutMs: 45_000,
  logger: workerLogger,
  // A referenced timer: while the runner waits, it is what keeps the worker process alive.
  delay: (ms: number, signal: AbortSignal): Promise<void> => sleep(ms, undefined, { signal }),
});

interface ClaimedRow extends ClaimedJob {
  /** DEAD when the claim found the lease expired on the job's last attempt. */
  readonly status: 'RUNNING' | 'DEAD';
}

type Settlement =
  | { readonly status: 'SUCCEEDED' }
  | {
      readonly status: 'FAILED_RETRYABLE' | 'DEAD';
      readonly code: string;
      /** Of a retry only: the earliest time of the next run, when later than the backoff. */
      readonly runAfter?: Date;
    };

const TIMED_OUT: JobResult = { outcome: 'retry', code: HANDLER_TIMEOUT };

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;

interface ErrorCause {
  readonly errorName: string;
  readonly errorCode?: string;
  /** Of a database error: the driver's error kind, such as DatabaseNotReachable. */
  readonly dbKind?: string;
  /** Of a database error: the SQLSTATE PostgreSQL answered with. */
  readonly dbCode?: string;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * What a log line may say about a caught error: its class name and its code, each only when
 * it is fixed text. Never the message, which can name hosts, statements and payload values.
 * Prisma reports every failed raw query with one code, so for a database error the line also
 * carries what the driver adapter attached: its error kind and PostgreSQL's SQLSTATE.
 */
function causeOf(error: unknown): ErrorCause {
  const { name, code } = (typeof error === 'object' && error !== null ? error : {}) as {
    name?: unknown;
    code?: unknown;
  };
  const errorName = typeof name === 'string' && ERROR_NAME.test(name) ? name : 'unknown';
  const driver = (error as { meta?: { driverAdapterError?: { cause?: unknown } } } | null)?.meta
    ?.driverAdapterError?.cause;
  const { kind, originalCode } = (typeof driver === 'object' && driver !== null ? driver : {}) as {
    kind?: unknown;
    originalCode?: unknown;
  };
  return {
    errorName,
    ...(typeof code === 'string' && JOB_ERROR_CODE.test(code) && { errorCode: code }),
    ...(typeof kind === 'string' && ERROR_NAME.test(kind) && { dbKind: kind }),
    ...(typeof originalCode === 'string' &&
      SQLSTATE.test(originalCode) && { dbCode: originalCode }),
  };
}

/** Turns what a handler reported into what is recorded; anything malformed is HANDLER_ERROR. */
function settle(job: ClaimedJob, result: unknown): Settlement {
  const { outcome, code, runAfter } = (
    typeof result === 'object' && result !== null ? result : {}
  ) as {
    outcome?: unknown;
    code?: unknown;
    runAfter?: unknown;
  };
  if (outcome === 'succeeded') return { status: 'SUCCEEDED' };
  const safeCode = typeof code === 'string' && JOB_ERROR_CODE.test(code) ? code : HANDLER_ERROR;
  const last = outcome === 'dead' || job.attempts >= job.maxAttempts;
  if (last) return { status: 'DEAD', code: safeCode };
  // A date that is not valid is ignored: the backoff alone decides.
  const later =
    outcome === 'retry' && runAfter instanceof Date && !Number.isNaN(runAfter.getTime())
      ? { runAfter }
      : {};
  return { status: 'FAILED_RETRYABLE', code: safeCode, ...later };
}

@Injectable()
export class JobRunner implements OnApplicationBootstrap, OnModuleDestroy {
  /** Names this runner in lease_owner, for diagnosis only; fencing uses the generation. */
  readonly leaseOwner = uuidv7();
  /** Aborted when shutdown begins: no new claim, and the idle wait ends. */
  private readonly stop = new AbortController();
  /** Aborted when the drain ends: a result that arrives later is dropped. */
  private readonly closed = new AbortController();
  private readonly inFlight = new Set<Promise<number>>();
  private runningJobs = 0;
  private claimFailing = false;
  private loop: Promise<void> | undefined;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaClient,
    @Inject(WorkerReadiness) private readonly readiness: Pick<WorkerReadiness, 'current'>,
    @Inject(JOB_HANDLERS) private readonly handlers: JobHandlers,
    @Inject(JOB_RUNNER_OPTIONS) private readonly options: JobRunnerOptions,
  ) {}

  onApplicationBootstrap(): void {
    this.log('info', 'job.runner_started', 'Job runner started', {
      leaseOwner: this.leaseOwner,
      types: this.handledTypes(),
    });
    this.loop = this.poll();
  }

  /**
   * Stops claiming and waits for the running handlers up to the drain limit. A job that is not
   * recorded by then keeps its lease and is claimed again once the lease expires. Nest destroys
   * this module before the database module, so the results are recorded on an open connection.
   */
  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    this.log('info', 'job.shutdown_started', 'Job runner stopped claiming', {
      running: this.runningJobs,
    });
    const limit = new AbortController();
    const drained = await Promise.race([
      Promise.allSettled([...this.inFlight]).then(() => true),
      this.options.delay(this.options.drainMs, limit.signal).then(
        () => false,
        () => false,
      ),
    ]);
    limit.abort();
    this.closed.abort();
    if (drained) {
      await this.loop;
    } else {
      this.log('warn', 'job.drain_timeout', 'Jobs still running at the drain limit', {
        running: this.runningJobs,
      });
    }
  }

  /**
   * Claims one batch, runs its handlers together and records each result. Resolves with the
   * number of jobs claimed once every one of them is settled. Never rejects.
   */
  runOnce(): Promise<number> {
    const batch = this.runBatch().finally(() => this.inFlight.delete(batch));
    this.inFlight.add(batch);
    return batch;
  }

  private async poll(): Promise<void> {
    const { signal } = this.stop;
    while (!signal.aborted) {
      const claimed = await this.runOnce();
      // A full batch means more may be due: claim again at once.
      if (claimed >= this.options.batchSize) continue;
      try {
        await this.options.delay(this.options.idlePollMs, signal);
      } catch {
        return;
      }
    }
  }

  // shortcut: the next claim waits for the whole batch, so one slow handler delays the others
  // by up to the handler time limit; claim into free slots when a job type runs long.
  private async runBatch(): Promise<number> {
    if (this.stop.signal.aborted) return 0;
    const types = this.claimableTypes();
    if (types.length === 0) return 0;

    let claimed: ClaimedRow[];
    try {
      claimed = await this.claim(types);
      this.claimFailing = false;
    } catch (error: unknown) {
      // The database can go away between two readiness checks. One line per run of failures;
      // the caught error can name hosts and statements, so only its class and code are logged.
      if (!this.claimFailing) {
        this.log('error', 'job.claim_failed', 'Claiming jobs failed', { ...causeOf(error) });
      }
      this.claimFailing = true;
      return 0;
    }

    const runs: Promise<void>[] = [];
    for (const job of claimed) {
      if (job.status === 'DEAD') this.logDead(job, LEASE_EXPIRED);
      else runs.push(this.runJob(job));
    }
    await Promise.all(runs);
    return claimed.length;
  }

  /** The job types that may be claimed now; none while the database does not answer. */
  private claimableTypes(): JobType[] {
    const state = this.readiness.current();
    // `degraded` is storage down, database up: a job type that needs storage is in NEEDS_STORAGE,
    // because every run of it would fail while storage is down and use up its attempts.
    if (state !== 'ready' && state !== 'degraded') return [];
    const types = this.handledTypes();
    return state === 'degraded' ? types.filter((type) => !NEEDS_STORAGE.includes(type)) : types;
  }

  private handledTypes(): JobType[] {
    return (Object.keys(this.handlers) as JobType[]).filter(
      (type) => this.handlers[type] !== undefined,
    );
  }

  /**
   * One statement in one short transaction. Jobs whose lease expired come first, then due jobs,
   * together at most one batch. A job whose lease expired on its last attempt is not run again:
   * it ends as DEAD here, so a job that kills its worker stops at max_attempts.
   *
   * This is the documented exception to lockRows (System Design 4.8.3 "Jobs"): the rows are
   * locked with a raw FOR UPDATE SKIP LOCKED, which never waits, so two runners never claim the
   * same job and never block each other. The `due` arm repeats the predicate of the partial
   * index jobs_run_after_claimable_idx; the `expired` arm has no index.
   */
  private claim(types: JobType[]): Promise<ClaimedRow[]> {
    const { batchSize, leaseSeconds } = this.options;
    return runInTransaction(
      this.prisma,
      ({ tx }) => tx.$queryRaw<ClaimedRow[]>`
        WITH expired AS (
          SELECT id, attempts >= max_attempts AS exhausted FROM jobs
           WHERE status = 'RUNNING' AND lease_expires_at <= now()
             AND type = ANY(${types}::job_type[])
           ORDER BY lease_expires_at, id
           LIMIT ${batchSize}::integer
           FOR UPDATE SKIP LOCKED
        ), due AS (
          SELECT id, false AS exhausted FROM jobs
           WHERE status IN ('PENDING', 'FAILED_RETRYABLE') AND run_after <= now()
             AND type = ANY(${types}::job_type[])
           ORDER BY run_after, id
           LIMIT ${batchSize}::integer - (SELECT count(*) FROM expired)
           FOR UPDATE SKIP LOCKED
        ), picked AS (
          SELECT id, exhausted FROM expired UNION ALL SELECT id, exhausted FROM due
        )
        UPDATE jobs j
           SET status = (CASE WHEN p.exhausted THEN 'DEAD' ELSE 'RUNNING' END)::job_status,
               attempts = j.attempts + CASE WHEN p.exhausted THEN 0 ELSE 1 END,
               lease_generation = j.lease_generation + 1,
               lease_owner = CASE WHEN p.exhausted THEN NULL ELSE ${this.leaseOwner} END,
               lease_expires_at = CASE WHEN p.exhausted THEN NULL
                 ELSE now() + ${leaseSeconds}::integer * interval '1 second' END,
               last_error = CASE WHEN p.exhausted THEN ${LEASE_EXPIRED} ELSE j.last_error END,
               completed_at = CASE WHEN p.exhausted THEN now() END
          FROM picked p
         WHERE j.id = p.id
        RETURNING j.id, j.type, j.payload, j.status, j.attempts,
                  j.max_attempts AS "maxAttempts", j.lease_generation AS "leaseGeneration"`,
      { label: 'jobs.claim' },
    );
  }

  /** Never rejects: a failing handler is a result, and a failing record is logged. */
  private async runJob(job: ClaimedRow): Promise<void> {
    this.runningJobs += 1;
    const timeLimit = new AbortController();
    let result: unknown;
    let cause: ErrorCause | undefined;
    try {
      const handler = this.handlers[job.type];
      if (handler === undefined) throw new Error('No handler for a claimed job type.');
      const { id, type, payload, attempts, maxAttempts, leaseGeneration } = job;
      result = await Promise.race([
        handler({ id, type, payload, attempts, maxAttempts, leaseGeneration }),
        // The handler is not cancelled: what it reports after the limit is ignored.
        this.options
          .delay(
            this.options.handlerTimeoutMs,
            AbortSignal.any([timeLimit.signal, this.closed.signal]),
          )
          .then(() => TIMED_OUT),
      ]);
    } catch (error: unknown) {
      // The error's message can hold anything, so it is neither stored nor logged; its class
      // and code go to the log line of the result.
      result = { outcome: 'retry', code: HANDLER_ERROR };
      cause = causeOf(error);
    } finally {
      timeLimit.abort();
    }
    // Past the drain limit the database connection is closing: the job keeps its lease.
    if (!this.closed.signal.aborted) await this.record(job, settle(job, result), cause);
    this.runningJobs -= 1;
  }

  /** Records the result only while this runner still holds the lease it claimed. */
  private async record(job: ClaimedRow, settlement: Settlement, cause?: ErrorCause): Promise<void> {
    const { status } = settlement;
    const fields =
      status === 'SUCCEEDED'
        ? Prisma.sql`completed_at = now()`
        : status === 'DEAD'
          ? Prisma.sql`completed_at = now(), last_error = ${settlement.code}`
          : Prisma.sql`run_after = GREATEST(
                         now() + ${backoffSeconds(job.attempts)}::integer * interval '1 second',
                         ${settlement.runAfter ?? null}::timestamptz),
                       last_error = ${settlement.code}`;
    let written: number;
    try {
      written = await this.prisma.$executeRaw`
        UPDATE jobs
           SET status = ${status}::job_status, lease_owner = NULL, lease_expires_at = NULL,
               ${fields}
         WHERE id = ${job.id}::uuid AND lease_generation = ${job.leaseGeneration}::bigint`;
    } catch (error: unknown) {
      // The job keeps its lease. After it expires the job runs again, or ends as DEAD when
      // this was its last attempt.
      this.logJob('error', 'job.record_failed', 'Recording a job result failed', job, {
        outcome: status,
        ...causeOf(error),
      });
      return;
    }
    if (written === 0) {
      // Another runner claimed the job after this lease expired: this result is dropped.
      this.logJob('warn', 'job.lease_lost', 'Job lease lost; result dropped', job, {
        leaseGeneration: String(job.leaseGeneration),
        outcome: status,
      });
    } else if (status === 'SUCCEEDED') {
      this.logJob('info', 'job.succeeded', 'Job succeeded', job, {});
    } else if (status === 'DEAD') {
      this.logDead(job, settlement.code, cause);
    } else {
      this.logJob('warn', 'job.retry', 'Job failed; it will run again', job, {
        maxAttempts: job.maxAttempts,
        code: settlement.code,
        ...cause,
      });
    }
  }

  /** The one `error` line of a job that will not run again. */
  private logDead(job: ClaimedRow, code: string, cause?: ErrorCause): void {
    this.logJob('error', 'job.dead', 'Job is dead; it will not run again', job, {
      maxAttempts: job.maxAttempts,
      code,
      ...cause,
    });
  }

  /** IDs, the type, counts and fixed codes only; never the payload. */
  private logJob(
    level: 'info' | 'warn' | 'error',
    event: string,
    text: string,
    job: ClaimedRow,
    fields: Record<string, unknown>,
  ): void {
    this.log(level, event, text, {
      jobId: job.id,
      type: job.type,
      attempts: job.attempts,
      ...fields,
    });
  }

  private log(
    level: 'info' | 'warn' | 'error',
    event: string,
    text: string,
    fields: Record<string, unknown>,
  ): void {
    this.options.logger.write(level, { event, ...fields }, text);
  }
}
