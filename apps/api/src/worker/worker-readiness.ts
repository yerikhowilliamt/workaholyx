import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';

import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { ReadinessService } from '../health/readiness.service.js';
import { WORKER_READINESS_INTERVAL_MS, type WorkerReadinessFile } from './worker-health.js';

/**
 * The worker has no HTTP listener (B0.3), so its readiness is a file: the same
 * dependency checks as the API, rewritten every interval. A container
 * healthcheck runs `node dist/worker-healthcheck.js`, which reads it.
 */
@Injectable()
export class WorkerReadiness implements OnApplicationShutdown {
  private readonly logger = new Logger(WorkerReadiness.name);
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly readiness: ReadinessService,
    @Inject(ENVIRONMENT) private readonly environment: Environment,
  ) {}

  /** Called by worker.ts after the shutdown hooks are enabled (ERR-003). */
  start(intervalMs: number = WORKER_READINESS_INTERVAL_MS): void {
    // A file left by a previous process must not vouch for this one.
    this.running = rm(this.environment.workerReadinessFile, { force: true })
      .catch(() => undefined)
      .then(() => this.publish());
    this.timer = setInterval(() => {
      this.running = this.running.then(() => this.publish());
    }, intervalMs);
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
    await rm(this.environment.workerReadinessFile, { force: true }).catch(() => undefined);
  }

  private async publish(): Promise<void> {
    if (this.isStopped()) return;
    try {
      const report = await this.readiness.check();
      if (this.isStopped()) return;
      const file = this.environment.workerReadinessFile;
      const content: WorkerReadinessFile = { ...report, checkedAt: new Date().toISOString() };
      await mkdir(dirname(file), { recursive: true });
      // Write then rename: the healthcheck never reads a half-written file.
      const temporary = `${file}.${String(process.pid)}.tmp`;
      await writeFile(temporary, JSON.stringify(content));
      await rename(temporary, file);
    } catch (error) {
      this.logger.error(
        { errorName: error instanceof Error ? error.name : 'Unknown' },
        'Could not write the worker readiness file',
      );
    }
  }
}
