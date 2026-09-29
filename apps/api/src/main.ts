import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module.js';
import { reportBootstrapError } from './bootstrap-error.js';
import { ENVIRONMENT } from './config/config.module.js';
import type { Environment } from './config/environment.js';
import { configureHttpApp } from './http/configure-http-app.js';

async function bootstrap(): Promise<void> {
  // Logs made before the structured logger is in place are replayed through it.
  const app = await NestFactory.create(AppModule, { abortOnError: false, bufferLogs: true });
  configureHttpApp(app);
  app.enableShutdownHooks();
  const environment = app.get<Environment>(ENVIRONMENT);
  await app.listen(environment.apiPort, environment.apiHost);
}

bootstrap().catch((error: unknown) => {
  reportBootstrapError('API', error);
});
