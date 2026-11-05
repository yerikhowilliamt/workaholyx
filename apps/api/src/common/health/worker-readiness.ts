import { utimesSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type ApiLogger, workerLogger } from '../logging/logger.module';
import { HealthService, type ReadinessReport, type ReadinessStatus } from './health.service';

/**
 * The worker has no HTTP layer, so a Docker healthcheck reads this file instead, through a shell:
 * `test -n "$(find /tmp/workaholyx-worker-ready -mmin -0.5)"` (exit 0 while the file was modified
 * less than 30 s ago). The file exists only while the worker is ready or degraded, and every
 * check that finds it so refreshes the modification time, so a stuck event loop fails the
 * healthcheck although the file is still there. The file is removed at startup, when the
 * database is down, and at shutdown, so a file left by a crashed worker never counts.
 */
export const WORKER_READINESS_FILE = '/tmp/workaholyx-worker-ready';

// Not a System Design §6.2 value and not an environment variable. Each check ends within the
// health timeouts, so a cycle is short compared with this. Refreshes are then at most about 7 s
// apart, and the healthcheck's 30 s (a deployment value) allows about four missed ones.
export const WORKER_READINESS_INTERVAL_MS = 5000;

export const WORKER_READINESS_OPTIONS = Symbol('WORKER_READINESS_OPTIONS');

export interface WorkerReadinessOptions {
  readonly filePath: string;
  readonly intervalMs: number;
  readonly logger: ApiLogger;
}

// Only tests replace these, through the WORKER_READINESS_OPTIONS provider.
export const DEFAULT_WORKER_READINESS_OPTIONS: WorkerReadinessOptions = Object.freeze({
  filePath: WORKER_READINESS_FILE,
  intervalMs: WORKER_READINESS_INTERVAL_MS,
  logger: workerLogger,
});

/** `unknown` until the first check has finished. */
export type WorkerReadinessState = ReadinessStatus | 'unknown';

const FILE_CONTENT = 'ready\n';

/**
 * Keeps the readiness file in step with the dependency checks of the health module. Ready
 * means the database answers; a down storage is `degraded`, which still counts as ready,
 * because S3 failure only stops upload finalization and confirmed purge (System Design §8.2).
 * Job processing (B2) reads `current()` to decide per job type.
 */
@Injectable()
export class WorkerReadiness implements OnApplicationBootstrap, OnModuleDestroy {
  private state: WorkerReadinessState = 'unknown';
  /** The last reported combination, so a log line is written only when it changes. */
  private reported: string | undefined;
  private fileWritten = false;
  private stopped = false;
  private inFlight: Promise<ReadinessStatus> | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly health: HealthService,
    @Inject(WORKER_READINESS_OPTIONS) private readonly options: WorkerReadinessOptions,
  ) {}

  /** The status of the latest finished check. */
  current(): WorkerReadinessState {
    return this.state;
  }

  async onApplicationBootstrap(): Promise<void> {
    // A file from a crashed worker must not make this one look ready before it is checked.
    await this.removeFile();
    await this.check();
    this.schedule();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.inFlight;
    await this.removeFile();
  }

  /**
   * Runs the dependency checks and updates the file. A call made while a check is running
   * shares that check, so checks never overlap.
   */
  check(): Promise<ReadinessStatus> {
    this.inFlight ??= this.run().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async run(): Promise<ReadinessStatus> {
    const report = await this.health.readiness();
    // A check that finished after shutdown began must not bring the file back.
    if (this.stopped) return report.status;
    this.state = report.status;
    this.log(report);
    if (report.status === 'unavailable') await this.removeFile();
    else if (this.fileWritten) await this.refreshFile();
    else await this.writeFile();
    return report.status;
  }

  /** The next check starts only after the previous one finished and the interval passed. */
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      const next = (): void => {
        this.schedule();
      };
      void this.check().then(next, () => {
        // Unexpected: the checks and file operations handle their own failures.
        this.logFileError('check');
        next();
      });
    }, this.options.intervalMs);
    this.timer.unref();
  }

  /** Written next to the target and renamed into place, so a reader never sees half a file. */
  private async writeFile(): Promise<void> {
    const { filePath } = this.options;
    const temporary = `${filePath}.tmp-${String(process.pid)}`;
    try {
      await writeFile(temporary, FILE_CONTENT);
      await rename(temporary, filePath);
      this.fileWritten = true;
    } catch {
      this.fileWritten = false;
      await rm(temporary, { force: true }).catch(() => undefined);
      this.logFileError('write');
    }
  }

  /**
   * Moves the modification time forward and keeps the content. Synchronous on purpose: it takes
   * microseconds on a local file, so the check ends with no file I/O left before the next one is
   * scheduled. A file that cannot be refreshed, for example one deleted from outside, is written
   * again; only a failed write is logged.
   */
  private async refreshFile(): Promise<void> {
    try {
      const now = new Date();
      utimesSync(this.options.filePath, now, now);
    } catch {
      await this.writeFile();
    }
  }

  private async removeFile(): Promise<void> {
    try {
      await rm(this.options.filePath, { force: true });
      this.fileWritten = false;
    } catch {
      this.logFileError('remove');
    }
  }

  private log(report: ReadinessReport): void {
    const { database, storage } = report.checks;
    const fields = { status: report.status, database: database.status, storage: storage.status };
    const signature = JSON.stringify(fields);
    if (signature === this.reported) return;
    this.reported = signature;
    this.options.logger.write(
      'info',
      { event: 'worker.readiness_changed', ...fields },
      'Worker readiness changed',
    );
  }

  /** Fixed fields only; the caught error's message is never copied. */
  private logFileError(operation: 'check' | 'write' | 'remove'): void {
    this.options.logger.write(
      'error',
      { event: 'worker.readiness_error', operation },
      'Worker readiness file could not be updated',
    );
  }
}
