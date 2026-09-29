import { type DestinationStream, type Logger, pino, stdSerializers, stdTimeFunctions } from 'pino';

import type { LogLevel } from '../config/environment.js';
import { redactLogValue } from './redaction.js';

/** Keys whose values a serializer below replaces; `redactLogValue` leaves them to it. */
const SERIALIZED_KEYS: ReadonlySet<string> = new Set(['req', 'res', 'err']);

/**
 * Request and response serializers keep an allow-list: no headers, no body, no
 * query string (verification and reset links carry tokens there). pino-http
 * must be given these too, or its own serializers (with headers) win.
 */
export const LOG_SERIALIZERS = {
  req: (request: { method?: unknown; url?: unknown }) => ({
    method: request.method,
    path: typeof request.url === 'string' ? request.url.split('?', 1)[0] : undefined,
  }),
  res: (response: { statusCode?: unknown }) => ({ statusCode: response.statusCode }),
  err: (error: unknown) => (error instanceof Error ? stdSerializers.err(error) : error),
};

/**
 * Applies the redaction list to each finished line before it reaches
 * `destination`. This is the pass that covers every entry: pino builds child
 * bindings (`logger.child({...})`) without the log formatter, and serializer
 * output is added after it.
 */
export function redactingDestination(destination: DestinationStream): DestinationStream {
  return {
    write(line: string): void {
      destination.write(`${JSON.stringify(redactLogValue(JSON.parse(line)))}\n`);
    },
  };
}

/**
 * The one pino logger of a process (API or worker): one JSON object per line,
 * redacted twice. The log formatter works on the values before serialization,
 * so binary data (file contents) and error fields are recognized; the
 * destination pass then redacts the whole line.
 */
export function createRootLogger(level: LogLevel, destination: DestinationStream): Logger {
  return pino(
    {
      level,
      timestamp: stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
        log: (entry) => redactLogValue(entry, SERIALIZED_KEYS) as Record<string, unknown>,
      },
      serializers: LOG_SERIALIZERS,
    },
    redactingDestination(destination),
  );
}
