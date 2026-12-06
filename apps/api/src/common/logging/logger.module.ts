import { AsyncLocalStorage } from 'node:async_hooks';
import { Global, HttpException, type LoggerService, Module } from '@nestjs/common';
import pino, { type DestinationStream, type Logger } from 'pino';
import { REDACTED, redactLogLine } from './redaction';

/** The request being served. Set by the request ID middleware, read by every ApiLogger line. */
export interface RequestContext {
  readonly requestId: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export const API_SERVICE = 'workaholyx-api';
export const WORKER_SERVICE = 'workaholyx-worker';

export function createJsonLogger(
  destination: DestinationStream = process.stdout,
  service: string = API_SERVICE,
): Logger {
  return pino(
    {
      level: 'info',
      base: { service, pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime,
      serializers: { err: exceptionDetails },
      hooks: {
        // Pino otherwise copies Error.message (or err.message) into msg before
        // serialization. Supply fixed text and classify errors without raw names.
        logMethod(args, method) {
          const first: unknown = args[0];
          if (
            args.length === 1 &&
            first !== null &&
            typeof first === 'object' &&
            (first instanceof Error || Object.hasOwn(first, 'err'))
          ) {
            method.call(this, first, 'Application error');
          } else {
            method.apply(this, args);
          }
        },
        streamWrite: redactLogLine,
      },
    },
    destination,
  );
}

/**
 * A startup failure for the operator. Its message is built only from fixed text and the names
 * of what failed (an environment variable, the database connection), never from a value, a URL
 * or a credential, so ApiLogger writes it. Every other error's text stays redacted.
 */
export class StartupError extends Error {}

/**
 * An operational event from code that has no injected logger, sent through Nest's Logger:
 *
 *   new Logger('Transaction').error(new LogEvent('transaction.deadlock', { label }, 'Deadlock'));
 *
 * ApiLogger writes it as its own event with its fields, in the API and in the worker alike, where
 * an error string would become a redacted `nest.error` line. Fields hold fixed codes, labels the
 * code chose and counts, never a request value or an error's text.
 */
export class LogEvent {
  constructor(
    readonly event: string,
    readonly fields: Readonly<Record<string, string | number>>,
    readonly message: string,
  ) {}
}

/** Fixed classifications only; an Error's mutable name/message is not trusted. */
export function exceptionDetails(exception: unknown): Record<string, unknown> {
  const type =
    exception instanceof HttpException
      ? 'HttpException'
      : exception instanceof TypeError
        ? 'TypeError'
        : exception instanceof RangeError
          ? 'RangeError'
          : exception instanceof SyntaxError
            ? 'SyntaxError'
            : exception instanceof Error
              ? 'Error'
              : typeof exception;
  return { type, message: REDACTED, stack: REDACTED, cause: REDACTED };
}

const frameworkContexts = new Set([
  'NestFactory',
  'InstanceLoader',
  'RoutesResolver',
  'RouterExplorer',
  'NestApplication',
  'ExceptionHandler',
  'PrismaService',
]);

/**
 * Nest adapter and injectable API logger. Application messages/events must be fixed
 * operational text. Error strings and optional trace arguments are never copied, except the
 * message of a StartupError (event `startup.failed`, field `problem`) and the fields of a
 * LogEvent.
 * Use write() for structured diagnostics, rather than interpolating an exception.
 */
export class ApiLogger implements LoggerService {
  constructor(private readonly output: Logger) {}

  write(
    level: 'info' | 'warn' | 'error' | 'fatal' | 'debug' | 'trace',
    fields: Record<string, unknown>,
    event: string,
  ): void {
    // Inside a request every line carries its ID, including lines from the exception
    // filter and from code that has no access to the request object.
    const requestId = requestContext.getStore()?.requestId;
    this.output[level](requestId === undefined ? fields : { requestId, ...fields }, event);
  }

  /** A child of the underlying logger (same level, serializers and final-record redaction). */
  child(bindings: Record<string, unknown>): Logger {
    return this.output.child(bindings);
  }

  log(message: unknown, ...params: unknown[]): void {
    this.framework('info', message, params);
  }

  warn(message: unknown, ...params: unknown[]): void {
    this.framework('warn', message, params);
  }

  error(message: unknown, ...params: unknown[]): void {
    this.framework('error', message, params);
  }

  fatal(message: unknown, ...params: unknown[]): void {
    this.framework('fatal', message, params);
  }

  debug(message: unknown, ...params: unknown[]): void {
    this.framework('debug', message, params);
  }

  verbose(message: unknown, ...params: unknown[]): void {
    this.framework('trace', message, params);
  }

  private framework(
    level: 'info' | 'warn' | 'error' | 'fatal' | 'debug' | 'trace',
    message: unknown,
    params: unknown[],
  ): void {
    const last = params.at(-1);
    const context = typeof last === 'string' && frameworkContexts.has(last) ? last : undefined;
    const isError = level === 'error' || level === 'fatal' || message instanceof Error;
    if (message instanceof StartupError) {
      // Under a field name the redaction list does not hold; never the stack or the cause.
      this.write(level, { context, problem: message.message }, 'startup.failed');
    } else if (message instanceof LogEvent) {
      this.write(level, { context, event: message.event, ...message.fields }, message.message);
    } else if (isError) {
      this.write(level, { context, error: exceptionDetails(message) }, 'nest.error');
    } else if (typeof message === 'string') {
      this.write(level, { context }, message);
    } else {
      this.write(level, { context, details: message }, 'nest.log');
    }
  }
}

// Existing suites need no console noise; focused logging tests supply a real capture
// destination. Both destinations retain the same level and final-record redaction.
const destination: DestinationStream =
  process.env.NODE_ENV === 'test' ? { write: () => undefined } : process.stdout;

// Bootstrap and DI share the same instance, so even application-creation failures
// use JSON. Importing this module does not override the worker's framework logger.
export const apiLogger = new ApiLogger(createJsonLogger(destination));

// The worker reuses the same policy (level, JSON format, redaction) with its own label.
export const workerLogger = new ApiLogger(createJsonLogger(destination, WORKER_SERVICE));

@Global()
@Module({
  providers: [{ provide: ApiLogger, useValue: apiLogger }],
  exports: [ApiLogger],
})
export class LoggerModule {}
