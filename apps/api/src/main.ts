import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module.js';
import { reportBootstrapError } from './bootstrap-error.js';
import { ENVIRONMENT } from './config/config.module.js';
import type { Environment } from './config/environment.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { abortOnError: false });
  app.enableShutdownHooks();
  const environment = app.get<Environment>(ENVIRONMENT);
  await app.listen(environment.apiPort, environment.apiHost);
}

bootstrap().catch((error: unknown) => {
  reportBootstrapError('API', error);
});
