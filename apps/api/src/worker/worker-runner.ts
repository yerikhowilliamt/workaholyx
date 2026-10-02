import { Injectable, Logger } from '@nestjs/common';

import { JobRunner } from '../jobs/job-runner.js';

/**
 * The worker's work: the durable job loop (B1.3). Its pending timers keep the
 * process alive until shutdown, and it drains in-flight jobs before the
 * database disconnects (JobRunner.beforeApplicationShutdown).
 */
@Injectable()
export class WorkerRunner {
  private readonly logger = new Logger(WorkerRunner.name);

  constructor(private readonly jobs: JobRunner) {}

  /**
   * Called by worker.ts after the shutdown hooks are enabled. Not a bootstrap
   * hook: createApplicationContext runs those before enableShutdownHooks, so a
   * SIGTERM in between would skip the shutdown hooks (ERR-003).
   */
  start(): void {
    this.jobs.start();
    this.logger.log('Worker started');
  }
}
