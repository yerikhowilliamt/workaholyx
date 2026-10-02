import { Module } from '@nestjs/common';

import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { EmailModule } from './email/email.module.js';
import { ReadinessModule } from './health/readiness.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { ShutdownLogger } from './lifecycle/shutdown-logger.js';
import { LoggingModule } from './logging/logging.module.js';
import { StorageModule } from './storage/storage.module.js';
import { WorkerReadiness } from './worker/worker-readiness.js';
import { WorkerRunner } from './worker/worker-runner.js';

/** Root module of the worker process. */
@Module({
  imports: [
    ConfigModule,
    LoggingModule,
    DatabaseModule,
    StorageModule,
    ReadinessModule,
    JobsModule,
    EmailModule,
  ],
  providers: [WorkerRunner, WorkerReadiness, ShutdownLogger],
})
export class WorkerModule {}
