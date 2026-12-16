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
