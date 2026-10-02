// The worker's job loop (B1.3, System Design §4.7, §4.8.3 "Jobs", §6.1):
// claim a bounded batch in a short transaction, run each handler outside any
// transaction, then record each result in its own statement fenced by the
// claimed lease generation. A stalled worker whose lease was reclaimed
// therefore records nothing. Jobs are at least once: a result that cannot be
// recorded (a crash, a database outage, a reclaimed lease) means the job runs
// again, which is why handlers must be idempotent (job-handler.ts).
import { hostname } from 'node:os';

import { type BeforeApplicationShutdown, Inject, Injectable, Logger } from '@nestjs/common';

import { TUNING_VALUES } from '../config/config.module.js';
import type { TuningValues } from '../config/tuning-values.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { sqlState } from '../database/sql-state.js';
import { uuidv7 } from '../database/uuidv7.js';
import { buryExhaustedLeases, claimJobs, type ClaimedJob } from './claim-jobs.js';
import { retryDelayMs, sanitizeJobError } from './job-failure.js';
import { JobHandlerRegistry, MissingJobHandlerError } from './job-handler.js';

type Outcome = { ok: true } | { ok: false; error: unknown };

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'NonError';
}

@Injectable()
export class JobRunner implements BeforeApplicationShutdown {
  private readonly logger = new Logger(JobRunner.name);
  /** `lease_owner` of this process's claims: host, PID and a random suffix. */
  readonly workerId = `${hostname()}:${String(process.pid)}:${uuidv7().slice(-12)}`;
  private loop: Promise<void> | undefined;
  private stopping = false;
  private readonly inFlight = new Map<string, Promise<void>>();
  private wake: (() => void) | undefined;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(TUNING_VALUES) private readonly tuning: TuningValues,
    private readonly handlers: JobHandlerRegistry,
  ) {}

  /** Starts the claim loop. Called by the worker after its shutdown hooks are enabled (ERR-003). */
  start(): void {
    if (this.loop !== undefined) return;
    this.logger.log({ workerId: this.workerId }, 'Job runner started');
    this.loop = this.run();
  }

  /**
   * Claims one batch and runs it to completion, results recorded. Returns the
   * number of jobs claimed. The loop calls it repeatedly; tests call it
   * directly to step the runner.
   */
  async runOnce(): Promise<number> {
    if (this.stopping) return 0;
    for (const job of await buryExhaustedLeases(this.db)) {
      this.logger.error({ jobId: job.id, jobType: job.type }, 'Job is dead');
    }
    const { claimBatchSize, leaseMs } = this.tuning.jobRunner;
    const jobs = await claimJobs(this.db, {
      limit: claimBatchSize,
      workerId: this.workerId,
      leaseMs,
    });
    // The batch runs concurrently: run in turn, a later job could outlive its
    // lease before it even started.
    await Promise.all(jobs.map((job) => this.track(job)));
    return jobs.length;
  }

  /**
   * Stops claiming, then waits for the jobs in flight, at most
   * `shutdownTimeoutMs`. Jobs still running then are not released: they stay
   * RUNNING, are logged, and are reclaimed after their lease expires.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<true>((resolve) => {
      timer = setTimeout(() => {
        resolve(true);
      }, this.tuning.jobRunner.shutdownTimeoutMs);
    });
    const drained = Promise.allSettled([this.loop, ...this.inFlight.values()]).then(() => false);
    const expired = await Promise.race([drained, timedOut]);
    clearTimeout(timer);
    if (expired) {
      this.logger.warn(
        { jobIds: [...this.inFlight.keys()] },
        'Shutdown timed out with jobs in flight; they stay RUNNING until their lease expires',
      );
    } else if (this.loop !== undefined) {
      this.logger.log('Job runner stopped');
    }
  }

  /** Runs before the shutdown hooks, so the database is still connected while jobs drain. */
  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      let claimed = 0;
      try {
        claimed = await this.runOnce();
      } catch (error) {
        this.logger.error(
          { errorName: errorName(error), sqlState: sqlState(error) },
          'Job claim failed',
        );
      }
      if (claimed === 0) await this.idle(this.tuning.jobRunner.pollIntervalMs);
    }
  }

  private idle(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    });
  }

  private track(job: ClaimedJob): Promise<void> {
    const running = this.execute(job).finally(() => this.inFlight.delete(job.id));
    this.inFlight.set(job.id, running);
    return running;
  }

  private async execute(job: ClaimedJob): Promise<void> {
    let outcome: Outcome;
    try {
      const handler = this.handlers.get(job.type);
      if (handler === undefined) {
        throw new MissingJobHandlerError(`No handler is registered for ${job.type}`);
      }
      await handler.handle({
        id: job.id,
        type: job.type,
        payload: job.payload,
        attempt: job.attempts,
        leaseGeneration: job.leaseGeneration,
      });
      outcome = { ok: true };
    } catch (error) {
      outcome = { ok: false, error };
    }

    try {
      await this.record(job, outcome);
    } catch (error) {
      // The lease expires and the job runs again: at least once.
      this.logger.error(
        {
          jobId: job.id,
          jobType: job.type,
          errorName: errorName(error),
          sqlState: sqlState(error),
        },
        'Could not record the job result',
      );
    }
  }

  private async record(job: ClaimedJob, outcome: Outcome): Promise<void> {
    const generation = job.leaseGeneration;
    let updated: number;
    if (outcome.ok) {
      updated = await this.db.$executeRaw`
        UPDATE jobs
        SET status = 'SUCCEEDED', completed_at = now(), lease_expires_at = NULL
        WHERE id = ${job.id}::uuid AND lease_generation = ${generation} AND status = 'RUNNING'`;
    } else if (job.attempts >= job.maxAttempts) {
      updated = await this.db.$executeRaw`
        UPDATE jobs
        SET status = 'DEAD', lease_expires_at = NULL, last_error = ${sanitizeJobError(outcome.error)}
        WHERE id = ${job.id}::uuid AND lease_generation = ${generation} AND status = 'RUNNING'`;
      if (updated === 1) this.logger.error({ jobId: job.id, jobType: job.type }, 'Job is dead');
    } else {
      const { backoffBaseMs, backoffCapMs } = this.tuning.jobRunner;
      const delayMs = retryDelayMs(job.attempts, backoffBaseMs, backoffCapMs);
      updated = await this.db.$executeRaw`
        UPDATE jobs
        SET status = 'FAILED_RETRYABLE',
            run_after = now() + make_interval(secs => ${delayMs}::double precision / 1000),
            lease_expires_at = NULL,
            last_error = ${sanitizeJobError(outcome.error)}
        WHERE id = ${job.id}::uuid AND lease_generation = ${generation} AND status = 'RUNNING'`;
      if (updated === 1) {
        this.logger.warn(
          {
            jobId: job.id,
            jobType: job.type,
            attempt: job.attempts,
            errorName: errorName(outcome.error),
            retryInMs: delayMs,
          },
          'Job failed; it will be retried',
        );
      }
    }
    if (updated === 0) {
      this.logger.warn(
        {
          jobId: job.id,
          jobType: job.type,
          leaseGeneration: String(generation),
          outcome: outcome.ok ? 'succeeded' : 'failed',
        },
        'Job result not recorded: the lease was reclaimed',
      );
    }
  }
}
