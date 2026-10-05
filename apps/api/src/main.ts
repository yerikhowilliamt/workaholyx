import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

// Read directly until the configuration module (B0.7) validates the environment.
const DEFAULT_PORT = 3000;

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  // On SIGTERM/SIGINT, close the app and exit 0. Without useProcessExit, Nest re-raises
  // the signal after closing, so the process ends with 143 instead.
  app.enableShutdownHooks([], { useProcessExit: true });
  await app.listen(Number(process.env.PORT ?? DEFAULT_PORT));
}

void bootstrap();
