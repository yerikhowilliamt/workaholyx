import 'reflect-metadata';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { AppConfig } from './common/config/config.module';
import { configureApp } from './common/http/configure-app';
import { apiLogger } from './common/logging/logger.module';

/**
 * From the first SIGTERM or SIGINT on, no open connection takes a new request (System Design §8,
 * "stop admitting new work"; V-15). Closing the HTTP server ends only the idle connections: a
 * keep-alive connection busy with a request would go on serving the next ones. A request that
 * arrives later is dropped unprocessed, and the client reconciles it by its operation ID; a
 * request already running finishes, and its connection closes after the answer.
 */
function stopAdmittingOnSignal(app: NestExpressApplication): void {
  let stopping = false;
  const running = new Set<ServerResponse>();
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    if (stopping) {
      request.socket.destroy();
      return;
    }
    running.add(response);
    response.on('close', () => running.delete(response));
    // An answer whose headers were sent before the signal still announced keep-alive.
    response.on('finish', () => {
      if (stopping) request.socket.end();
    });
    next();
  });
  const stop = (): void => {
    stopping = true;
    for (const response of running) {
      if (!response.headersSent) response.setHeader('Connection', 'close');
    }
  };
  // Registered before Nest's shutdown hooks, so they run first.
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function bootstrap(): Promise<void> {
  // ConfigModule validates the environment while the app is created; an invalid
  // environment makes Nest log the error and exit with code 1.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: apiLogger });
  stopAdmittingOnSignal(app);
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
