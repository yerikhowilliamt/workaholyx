import { type INestApplicationContext, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigModule } from './common/config/config.module';
import { DatabaseModule } from './common/database/database.module';
import { HealthModule } from './common/health/health.module';
import {
  DEFAULT_WORKER_READINESS_OPTIONS,
  WORKER_READINESS_OPTIONS,
  WorkerReadiness,
} from './common/health/worker-readiness';
import { LoggerModule, workerLogger } from './common/logging/logger.module';
import {
  JOB_HANDLERS,
  JOB_RUNNER_DEFAULTS,
  JOB_RUNNER_OPTIONS,
  JobRunner,
} from './modules/jobs/job-runner';

// Nest 12 exports this options type only from '@nestjs/common/internal', so it is taken
// from the public factory signature instead.
type WorkerContextOptions = Parameters<typeof NestFactory.createApplicationContext>[1];

// The worker's root module. It shares domain code with the API but has no HTTP or
// Socket.IO layer (System Design §3, ADR-0001). JobRunner claims and runs the durable jobs of
// the types that have a handler in JOB_HANDLERS, while WorkerReadiness.current() reports that
// the database answers. The map is empty until the first job type is registered, so the runner
// claims nothing yet; its poll timer is what keeps the worker process alive.
//
// HealthModule brings its HTTP controller, which has no route in an application context but
// still needs ApiLogger for injection, hence LoggerModule. The readiness checks themselves
// log through the worker's own logger (label `workaholyx-worker`), set in the options.
@Module({
  imports: [LoggerModule, ConfigModule, DatabaseModule, HealthModule],
  providers: [
    WorkerReadiness,
    { provide: WORKER_READINESS_OPTIONS, useValue: DEFAULT_WORKER_READINESS_OPTIONS },
    JobRunner,
    { provide: JOB_HANDLERS, useValue: {} },
    { provide: JOB_RUNNER_OPTIONS, useValue: JOB_RUNNER_DEFAULTS },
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
