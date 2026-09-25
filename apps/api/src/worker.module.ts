import { Module } from '@nestjs/common';

import { ConfigModule } from './config/config.module.js';
import { ShutdownLogger } from './lifecycle/shutdown-logger.js';
import { WorkerRunner } from './worker/worker-runner.js';

/** Root module of the worker process. */
@Module({
  imports: [ConfigModule],
  providers: [WorkerRunner, ShutdownLogger],
})
export class WorkerModule {}
