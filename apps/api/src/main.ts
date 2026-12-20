import 'reflect-metadata';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { ShutdownSignal } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { AppConfig } from './common/config/config.module';
import { configureApp } from './common/http/configure-app';
import { apiLogger, LogEvent } from './common/logging/logger.module';

/**
 * From the first shutdown signal on, no open connection takes a new request (System Design §8,
 * "stop admitting new work"; V-15). Closing the HTTP server ends only the idle connections: a
 * keep-alive connection busy with a request would go on serving the next ones. A request that
 * arrives later is dropped unprocessed, and the client reconciles it by its operation ID; a
 * request already running finishes, and its connection closes after the answer.
 */
function stopAdmittingOnSignal(app: NestExpressApplication): void {
  let stopping = false;
  const running = new Set<ServerResponse>();
  // Running requests per connection: one pipelined behind them must not cut their answers.
  const busy = new Map<Socket, number>();
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const { socket } = request;
    if (stopping) {
      apiLogger.warn(
        new LogEvent(
          'http.request_dropped',
          { method: request.method ?? 'UNKNOWN' },
          'Request dropped: the API is shutting down',
        ),
      );
      // Behind a running request, the connection ends after that answer (below).
      if (!busy.has(socket)) socket.destroy();
      return;
    }
    running.add(response);
    busy.set(socket, (busy.get(socket) ?? 0) + 1);
    response.on('close', () => {
      running.delete(response);
      const left = (busy.get(socket) ?? 1) - 1;
      if (left > 0) {
        busy.set(socket, left);
        return;
      }
      busy.delete(socket);
      // An answer whose headers left before the signal still announced keep-alive.
      if (stopping) socket.end();
    });
    next();
  });
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    apiLogger.log(
      new LogEvent(
        'http.shutdown_started',
        { running: running.size },
        'API stopped admitting requests',
      ),
    );
    for (const response of running) {
      if (!response.headersSent) response.setHeader('Connection', 'close');
    }
  };
  // The signals Nest shuts down on when enableShutdownHooks gets no list. Registered before
  // Nest's listeners, so this runs first.
  for (const signal of Object.values(ShutdownSignal)) process.once(signal, stop);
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
