import { setTimeout as sleep } from 'node:timers/promises';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { type ApiLogger, exceptionDetails, workerLogger } from '../../common/logging/logger.module';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { UPLOAD_DRAIN_MARGIN_SECONDS } from '../jobs/clean-upload-attempt.handler';
import {
  checkDeletionJournalJob,
  cleanRetainedFileJob,
  cleanUploadAttemptJob,
  enqueueJob,
  purgeCardJob,
} from '../jobs/job-queue';
import { type RetentionCounts, sweepRetention } from './retention-sweeps';

// The worker's periodic maintenance: one round per interval, run by one worker at a time. A
// round first takes a transaction-level advisory lock in a holder transaction that stays open
// for the whole round and writes nothing; a worker that does not get the lock skips the round.
// The round's own work runs in separate transactions on other connections, so the holder locks
// no row. Everything a round does is safe to run twice, so a round that outlives the holder's
// time limit, and loses the lock, does no harm.

/** Not a System Design 6.2 value. Only tests replace it, through MAINTENANCE_TICK_OPTIONS. */
export interface MaintenanceTickOptions {
  /** The wait before each round, the first included. Also the holder transaction's limit. */
  readonly intervalMs: number;
  /** Rows per delete batch. */
  readonly batchSize: number;
  readonly logger: ApiLogger;
  /** Resolves after `ms`; rejects when `signal` aborts. */
  readonly delay: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const MAINTENANCE_TICK_OPTIONS = Symbol('MAINTENANCE_TICK_OPTIONS');

export const MAINTENANCE_TICK_DEFAULTS: MaintenanceTickOptions = Object.freeze({
  intervalMs: 5 * 60_000,
  batchSize: 1_000,
  logger: workerLogger,
  delay: (ms: number, signal: AbortSignal): Promise<void> => sleep(ms, undefined, { signal }),
});

/** The advisory lock key of a maintenance round. No other code takes an advisory lock. */
export const MAINTENANCE_LOCK_KEY = 1_101_002;

export type RoundResult = RetentionCounts | 'skipped' | 'failed';

/**
 * Enqueues CLEAN_UPLOAD_ATTEMPT for every ISSUED or STORED attempt whose drain margin has passed,
 * `batchSize` attempts per transaction, in ID order; stops between batches once `signal` aborts.
 * An attempt keeps its status until its job runs, so later rounds find it again and the job's key
 * keeps it to one job. Runs on `prisma`, never in the holder transaction. Returns the jobs created.
 */
export async function enqueueDrainedAttempts(
  prisma: PrismaClient,
  batchSize: number,
  signal: AbortSignal,
): Promise<number> {
  let created = 0;
  // The smallest UUID: every attempt ID sorts after it.
  let after = '00000000-0000-0000-0000-000000000000';
  while (!signal.aborted) {
    const { rows, jobs } = await prisma.$transaction(async (tx) => {
      const found = await tx.$queryRaw<{ id: string; cardId: string }[]>`
        SELECT id, card_id AS "cardId" FROM upload_attempts
         WHERE status IN ('ISSUED', 'STORED') AND id > ${after}::uuid
           AND expires_at + make_interval(secs => ${UPLOAD_DRAIN_MARGIN_SECONDS}) < clock_timestamp()
         ORDER BY id LIMIT ${batchSize}`;
      let enqueued = 0;
      for (const row of found) {
        if ((await enqueueJob(tx, cleanUploadAttemptJob(row.id, row.cardId))).created)
          enqueued += 1;
      }
      return { rows: found, jobs: enqueued };
    });
    created += jobs;
    const last = rows.at(-1);
    if (last === undefined || rows.length < batchSize) break;
    after = last.id;
  }
  return created;
}

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/**
 * Enqueues CLEAN_RETAINED_FILE again for every file whose cleanup decided the purge and whose job
 * then ended DEAD: the file is PURGED without purgedAt, and its object may still be stored (System
 * Design 5.4.3). The key names the newest dead job, so a dead job gets one replacement and a
 * replacement that dies gets its own. The search starts from the dead jobs, which are few, because
 * no index finds such files; a file whose dead job was deleted by hand is not found. `batchSize`
 * files per transaction, in ID order. Returns the jobs created.
 */
export async function enqueueUnfinishedPurges(
  prisma: PrismaClient,
  batchSize: number,
  signal: AbortSignal,
): Promise<number> {
  let created = 0;
  let after = '00000000-0000-0000-0000-000000000000';
  while (!signal.aborted) {
    const { rows, jobs } = await prisma.$transaction(async (tx) => {
      // CASE, not a WHERE filter, keeps a dead job's malformed ID from ever reaching the cast.
      const found = await tx.$queryRaw<{ id: string; cardId: string; deadJobId: string }[]>`
        SELECT DISTINCT ON (a.id) a.id, a.card_id AS "cardId", j.id AS "deadJobId"
          FROM jobs j
          JOIN attachments a
            ON a.id = CASE WHEN j.payload ->> 'attachmentId' ~* ${UUID_PATTERN}
                           THEN (j.payload ->> 'attachmentId')::uuid END
         WHERE j.type = 'CLEAN_RETAINED_FILE' AND j.status = 'DEAD'
           AND a.state = 'PURGED' AND a.purged_at IS NULL AND a.id > ${after}::uuid
         ORDER BY a.id, j.id DESC LIMIT ${batchSize}`;
      let enqueued = 0;
      for (const row of found) {
        if ((await enqueueJob(tx, cleanRetainedFileJob(row.id, row.cardId, row.deadJobId))).created)
          enqueued += 1;
      }
      return { rows: found, jobs: enqueued };
    });
    created += jobs;
    const last = rows.at(-1);
    if (last === undefined || rows.length < batchSize) break;
    after = last.id;
  }
  return created;
}

/**
 * Enqueues PURGE_CARD again for every card whose purge job ended DEAD and that still needs it:
 * its purge is authorized and the card exists, or the card is gone and has its deletion record,
 * so that only the journal's completion entry may be missing (System Design 5.4.2). A dead job is
 * never claimed again and the key of the first job is taken, so without this the card would stay
 * in cleanup for good. The key names the newest dead job, so a dead job gets one replacement and a
 * replacement that dies gets its own. A job that ended dead because the card was never authorized
 * or never existed is left alone. `batchSize` cards per transaction, in ID order. Returns the jobs
 * created.
 */
export async function enqueueDeadPurges(
  prisma: PrismaClient,
  batchSize: number,
  signal: AbortSignal,
): Promise<number> {
  let created = 0;
  let after = '00000000-0000-0000-0000-000000000000';
  while (!signal.aborted) {
    const { rows, jobs } = await prisma.$transaction(async (tx) => {
      // CASE, not a WHERE filter, keeps a dead job's malformed ID from ever reaching the cast.
      const found = await tx.$queryRaw<{ cardId: string; deadJobId: string }[]>`
        SELECT DISTINCT ON (d."cardId") d."cardId", d."deadJobId"
          FROM (SELECT CASE WHEN j.payload ->> 'cardId' ~* ${UUID_PATTERN}
                            THEN (j.payload ->> 'cardId')::uuid END AS "cardId",
                       j.id AS "deadJobId"
                  FROM jobs j WHERE j.type = 'PURGE_CARD' AND j.status = 'DEAD') d
         WHERE d."cardId" > ${after}::uuid
           AND (EXISTS (SELECT 1 FROM card_deletion_requests r
                         WHERE r.card_id = d."cardId" AND r.status = 'PURGE_AUTHORIZED')
                OR EXISTS (SELECT 1 FROM card_deletion_records x WHERE x.card_id = d."cardId"))
         ORDER BY d."cardId", d."deadJobId" DESC LIMIT ${batchSize}`;
      let enqueued = 0;
      for (const row of found) {
        if ((await enqueueJob(tx, purgeCardJob(row.cardId, row.deadJobId))).created) enqueued += 1;
      }
      return { rows: found, jobs: enqueued };
    });
    created += jobs;
    const last = rows.at(-1);
    if (last === undefined || rows.length < batchSize) break;
    after = last.cardId;
  }
  return created;
}

/**
 * Enqueues today's CHECK_DELETION_JOURNAL, the day taken from the database's clock in UTC: the
 * periodic jobs come from the tick, not from a job that schedules itself. Every round calls it;
 * the day in the key leaves one job a day. Runs on `prisma`, never in the holder transaction.
 * Returns the jobs created: 0 or 1.
 */
export async function enqueueJournalCheck(prisma: PrismaClient): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ day: string }[]>`
      SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`;
    if (row === undefined) throw new Error('The database answered no day.');
    return (await enqueueJob(tx, checkDeletionJournalJob(row.day))).created ? 1 : 0;
  });
}

@Injectable()
export class MaintenanceTick implements OnApplicationBootstrap, OnModuleDestroy {
  /** Aborted when shutdown begins: the wait ends, and no batch or round starts after it. */
  private readonly stop = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaClient,
    @Inject(AppConfig) private readonly config: AppConfig,
    @Inject(MAINTENANCE_TICK_OPTIONS) private readonly options: MaintenanceTickOptions,
  ) {}

  onApplicationBootstrap(): void {
    this.loop = this.run();
  }

  /** Waits for a running round, which stops after its current batch. */
  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    await this.loop;
  }

  private async run(): Promise<void> {
    for (;;) {
      try {
        await this.options.delay(this.options.intervalMs, this.stop.signal);
      } catch {
        return;
      }
      await this.runRound();
    }
  }

  /** One round, or `skipped` when another worker holds the lock. Never rejects. */
  async runRound(): Promise<RoundResult> {
    const { intervalMs, batchSize, logger } = this.options;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(${MAINTENANCE_LOCK_KEY}::bigint) AS locked`;
          if (row?.locked !== true) return 'skipped' as const;
          const counts = await sweepRetention(this.prisma, this.config.values, {
            batchSize,
            signal: this.stop.signal,
          });
          // Logged here: the deletes are committed even if the holder then fails (its time limit).
          logger.write('info', { event: 'retention.swept', ...counts }, 'Retention sweep finished');
          const jobs = await enqueueDrainedAttempts(this.prisma, batchSize, this.stop.signal);
          logger.write(
            'info',
            { event: 'upload_attempts.enqueued', jobs },
            'Upload cleanup enqueued',
          );
          const files = await enqueueUnfinishedPurges(this.prisma, batchSize, this.stop.signal);
          logger.write(
            'info',
            { event: 'retained_files.enqueued', jobs: files },
            'Retained-file cleanup enqueued again',
          );
          const purges = await enqueueDeadPurges(this.prisma, batchSize, this.stop.signal);
          logger.write(
            'info',
            { event: 'card_purges.enqueued', jobs: purges },
            'Card purge enqueued again',
          );
          if (!this.stop.signal.aborted) {
            const checks = await enqueueJournalCheck(this.prisma);
            logger.write(
              'info',
              { event: 'deletion_journal.enqueued', jobs: checks },
              'Deletion journal check enqueued',
            );
          }
          return counts;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: intervalMs,
        },
      );
    } catch (error: unknown) {
      // The error's text can name hosts and statements: its class only.
      logger.write(
        'error',
        { event: 'retention.failed', errorType: exceptionDetails(error).type },
        'Maintenance round failed; the next round runs again',
      );
      return 'failed';
    }
  }
}
