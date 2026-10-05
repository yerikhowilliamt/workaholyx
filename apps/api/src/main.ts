import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfig } from './common/config/config.module';

async function bootstrap(): Promise<void> {
  // ConfigModule validates the environment while the app is created; an invalid
  // environment makes Nest log the error and exit with code 1.
  const app = await NestFactory.create(AppModule);
  // On SIGTERM/SIGINT, close the app and exit 0. Without useProcessExit, Nest re-raises
  // the signal after closing, so the process ends with 143 instead.
  app.enableShutdownHooks([], { useProcessExit: true });
  await app.listen(app.get(AppConfig).env.port);
}

void bootstrap();
