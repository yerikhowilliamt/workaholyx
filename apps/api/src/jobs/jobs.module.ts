import { Module } from '@nestjs/common';

import { JobHandlerRegistry } from './job-handler.js';
import { JobRunner } from './job-runner.js';

/**
 * Durable jobs (System Design §4.7). `enqueueJob` is a plain function used
 * inside a caller's transaction and needs no module. The worker imports this
 * module for the runner; a module that handles a job type imports it and
 * registers its handler in the JobHandlerRegistry at init.
 */
@Module({
  providers: [JobHandlerRegistry, JobRunner],
  exports: [JobHandlerRegistry, JobRunner],
})
export class JobsModule {}
