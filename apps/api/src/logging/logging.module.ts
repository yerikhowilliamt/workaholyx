import { LoggerModule } from 'nestjs-pino';
import { type DestinationStream, destination, type Logger } from 'pino';

import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { createRootLogger } from './root-logger.js';

/** Where log lines go (`DestinationStream`): stdout; a test replaces this provider. */
export const LOG_DESTINATION = Symbol('LOG_DESTINATION');

/** The process's root pino `Logger`, the one every other log line derives from. */
export const ROOT_LOGGER = Symbol('ROOT_LOGGER');

/**
 * Structured JSON logging for the API and the worker (B0.10). nestjs-pino
 * routes Nest's `Logger` to the root logger (after `app.useLogger`), and inside
 * a request to that request's logger, so every line carries its `requestId`.
 *
 * `useExisting`: the request logger is created by the request context
 * middleware (http/request-context.ts), mounted before the body parser, not by
 * nestjs-pino's own middleware, which Nest mounts after it.
 */
export const LoggingModule = LoggerModule.forRootAsync({
  providers: [
    {
      provide: LOG_DESTINATION,
      // Synchronous, so the lines written during shutdown are not lost at exit.
      useFactory: (): DestinationStream => destination({ fd: 1, sync: true }),
    },
    {
      provide: ROOT_LOGGER,
      inject: [ENVIRONMENT, LOG_DESTINATION],
      useFactory: (environment: Environment, stream: DestinationStream): Logger =>
        createRootLogger(environment.logLevel, stream),
    },
  ],
  inject: [ROOT_LOGGER],
  useFactory: (root: Logger) => ({ pinoHttp: { logger: root }, useExisting: true as const }),
});
