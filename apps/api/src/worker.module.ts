import { type INestApplicationContext, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppConfig, ConfigModule } from './common/config/config.module';
import { DatabaseModule } from './common/database/database.module';
import { PrismaService } from './common/database/prisma.service';
import { HealthModule } from './common/health/health.module';
import {
  DEFAULT_WORKER_READINESS_OPTIONS,
  WORKER_READINESS_OPTIONS,
  WorkerReadiness,
} from './common/health/worker-readiness';
import { LoggerModule, workerLogger } from './common/logging/logger.module';
import { StorageModule } from './common/storage/storage.module';
import { OperationsStorage, StorageService } from './common/storage/storage.service';
import { createCheckDeletionJournalHandler } from './modules/jobs/check-deletion-journal.handler';
import { createCleanRetainedFileHandler } from './modules/jobs/clean-retained-file.handler';
import { createCleanUploadAttemptHandler } from './modules/jobs/clean-upload-attempt.handler';
import {
  JOB_HANDLERS,
  JOB_RUNNER_DEFAULTS,
  JOB_RUNNER_OPTIONS,
  JobRunner,
  type JobHandlers,
  type JobRunnerOptions,
} from './modules/jobs/job-runner';
import { createFinalizeChangeWindowHandler } from './modules/jobs/finalize-change-window.handler';
import { createPurgeCardHandler } from './modules/jobs/purge-card.handler';
import { createSendEmailHandler } from './modules/jobs/send-email.handler';
import { createVerifyChangeAnchorHandler } from './modules/jobs/verify-change-anchor.handler';
import {
  MAINTENANCE_TICK_DEFAULTS,
  MAINTENANCE_TICK_OPTIONS,
  MaintenanceTick,
} from './modules/retention/maintenance-tick';

// Nest 12 exports this options type only from '@nestjs/common/internal', so it is taken
// from the public factory signature instead.
type WorkerContextOptions = Parameters<typeof NestFactory.createApplicationContext>[1];

// The worker's root module. It shares domain code with the API but has no HTTP or
// Socket.IO layer (System Design §3, ADR-0001). JobRunner claims and runs the durable jobs of
// the types that have a handler in JOB_HANDLERS, while WorkerReadiness.current() reports that
// the database answers. The two dispute-window handlers, the two cleanups (upload attempts,
// retained files), the card purge and the deletion-journal check are always registered.
// SEND_EMAIL is registered only when SMTP_URL is set: without it the worker sends no email and
// claims no SEND_EMAIL job, so those jobs wait as PENDING, as do RELEASE_HANDLER jobs, which
// have no handler. The runner's poll timer keeps the worker process alive, also with an empty
// map.
// MaintenanceTick runs the periodic retention deletes and enqueues the upload cleanup, the
// replacements of dead cleanups and purges and the daily journal check, one worker at a time, and
// stops with the worker.
//
// HealthModule brings its HTTP controller, which has no route in an application context but
// still needs ApiLogger for injection, hence LoggerModule. The readiness checks themselves
// log through the worker's own logger (label `workaholyx-worker`), set in the options.
@Module({
  imports: [LoggerModule, ConfigModule, DatabaseModule, HealthModule, StorageModule],
  providers: [
    WorkerReadiness,
    { provide: WORKER_READINESS_OPTIONS, useValue: DEFAULT_WORKER_READINESS_OPTIONS },
    JobRunner,
    {
      provide: JOB_HANDLERS,
      inject: [AppConfig, PrismaService, JOB_RUNNER_OPTIONS, StorageService, OperationsStorage],
      useFactory: (
        config: AppConfig,
        prisma: PrismaService,
        { logger }: JobRunnerOptions,
        storage: StorageService,
        operations: OperationsStorage,
      ): JobHandlers => {
        const { email } = config.env;
        // These need no SMTP, so they run with or without it.
        const windowHandlers: JobHandlers = {
          VERIFY_CHANGE_ANCHOR: createVerifyChangeAnchorHandler({ prisma }),
          FINALIZE_CHANGE_WINDOW: createFinalizeChangeWindowHandler({ prisma }),
          CLEAN_UPLOAD_ATTEMPT: createCleanUploadAttemptHandler({ prisma, storage }),
          CLEAN_RETAINED_FILE: createCleanRetainedFileHandler({ prisma, storage }),
          PURGE_CARD: createPurgeCardHandler({
            prisma,
            storage,
            operations,
            journal: config.values.deletionJournal,
          }),
          CHECK_DELETION_JOURNAL: createCheckDeletionJournalHandler({
            prisma,
            operations,
            journal: config.values.deletionJournal,
            logger,
          }),
        };
        if (email === undefined) {
          logger.write(
            'warn',
            { event: 'email.disabled' },
            'Email is off: SMTP_URL is not set; SEND_EMAIL jobs wait',
          );
          return windowHandlers;
        }
        return {
          ...windowHandlers,
          SEND_EMAIL: createSendEmailHandler({
            prisma,
            config: { env: { ...config.env, email }, values: config.values },
            logger,
          }),
        };
      },
    },
    { provide: JOB_RUNNER_OPTIONS, useValue: JOB_RUNNER_DEFAULTS },
    MaintenanceTick,
    { provide: MAINTENANCE_TICK_OPTIONS, useValue: MAINTENANCE_TICK_DEFAULTS },
  ],
})
export class WorkerModule {}

/**
 * Creates the worker as a standalone application context: dependency injection and
 * lifecycle hooks only, no HTTP adapter and no listener. ConfigModule validates the
 * environment here; by default Nest then logs the error and exits with code 1. Tests pass
 * `abortOnError: false` to get a rejected promise instead. Logs use the shared JSON logger
 * under the worker's own service label; a caller's `logger` option replaces it.
 */
export function createWorkerContext(
  options?: WorkerContextOptions,
): Promise<INestApplicationContext> {
  return NestFactory.createApplicationContext(
    WorkerModule,
    Object.assign({ logger: workerLogger }, options),
  );
}
