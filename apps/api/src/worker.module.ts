import { Module } from '@nestjs/common';

import { ConfigModule } from './config/config.module.js';
import { ShutdownLogger } from './lifecycle/shutdown-logger.js';
import { LoggingModule } from './logging/logging.module.js';
import { WorkerRunner } from './worker/worker-runner.js';

/** Root module of the worker process. */
@Module({
  imports: [ConfigModule, LoggingModule],
  providers: [WorkerRunner, ShutdownLogger],
})
export class WorkerModule {}
