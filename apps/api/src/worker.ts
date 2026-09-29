import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';

import { reportBootstrapError } from './bootstrap-error.js';
import { WorkerModule } from './worker.module.js';
import { WorkerReadiness } from './worker/worker-readiness.js';
import { WorkerRunner } from './worker/worker-runner.js';

async function bootstrap(): Promise<void> {
  // An application context has no HTTP listener.
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    abortOnError: false,
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  app.get(WorkerRunner).start();
  app.get(WorkerReadiness).start();
}

bootstrap().catch((error: unknown) => {
  reportBootstrapError('Worker', error);
});
