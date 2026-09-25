import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';

// Keeps the worker process alive until shutdown. The job claim loop replaces
// this placeholder when typed jobs arrive; shutdown must then stop claiming and
// drain in-flight work (System Design §6.1).
const IDLE_INTERVAL_MS = 60_000;

@Injectable()
export class WorkerRunner implements OnApplicationShutdown {
  private readonly logger = new Logger(WorkerRunner.name);
  private timer: NodeJS.Timeout | undefined;

  /**
   * Called by worker.ts after the shutdown hooks are enabled. Not a bootstrap
   * hook: createApplicationContext runs those before enableShutdownHooks, so a
   * SIGTERM in between would skip the shutdown hooks.
   */
  start(): void {
    this.timer = setInterval(() => undefined, IDLE_INTERVAL_MS);
    this.logger.log('Worker started');
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
