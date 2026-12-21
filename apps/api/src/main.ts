import 'reflect-metadata';
import { ShutdownSignal } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { AppConfig } from './common/config/config.module';
import { createAdmissionGate } from './common/http/admission-gate';
import { configureApp } from './common/http/configure-app';
import { apiLogger } from './common/logging/logger.module';

async function bootstrap(): Promise<void> {
  // ConfigModule validates the environment while the app is created; an invalid
  // environment makes Nest log the error and exit with code 1.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: apiLogger });
  const gate = createAdmissionGate();
  app.use(gate.middleware);
  // The signals Nest shuts down on when enableShutdownHooks gets no list. Registered before
  // Nest's listeners, so the gate closes first.
  for (const signal of Object.values(ShutdownSignal)) process.once(signal, gate.stop);
  configureApp(app, app.get(AppConfig));
  // On SIGTERM/SIGINT, close the app and exit 0. Without useProcessExit, Nest re-raises
  // the signal after closing, so the process ends with 143 instead.
  app.enableShutdownHooks([], { useProcessExit: true });
  try {
    await app.listen(app.get(AppConfig).env.port);
  } catch (error: unknown) {
    await app.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  apiLogger.error(error);
  process.exitCode = 1;
});
