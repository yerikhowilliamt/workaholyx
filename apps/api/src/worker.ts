import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { reportBootstrapError } from './bootstrap-error.js';
import { WorkerModule } from './worker.module.js';
import { WorkerRunner } from './worker/worker-runner.js';

async function bootstrap(): Promise<void> {
  // An application context has no HTTP listener.
  const app = await NestFactory.createApplicationContext(WorkerModule, { abortOnError: false });
  app.enableShutdownHooks();
  app.get(WorkerRunner).start();
}

bootstrap().catch((error: unknown) => {
  reportBootstrapError('Worker', error);
});
