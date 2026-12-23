import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { apiLogger, LogEvent } from '../logging/logger.module';

/**
 * Stops the API admitting requests on every open connection once shutdown begins (System Design
 * §6.1, "stop admitting new work"; V-15). Closing the HTTP server ends only the idle
 * connections: a keep-alive connection busy with a request would go on serving the next ones.
 * After `stop()`, a request that arrives is dropped unprocessed (the client reconciles it by its
 * operation ID); a request already running finishes, and its connection is closed after the
 * answer. `middleware` must run before any other, so a dropped request reaches no handler:
 *
 *   const gate = createAdmissionGate();
 *   app.use(gate.middleware);
 *   process.once('SIGTERM', gate.stop);
 */
export function createAdmissionGate(): {
  middleware: (request: IncomingMessage, response: ServerResponse, next: () => void) => void;
  stop: () => void;
} {
  let stopping = false;
  const running = new Set<ServerResponse>();
  // Running requests per connection: one pipelined behind them must not cut their answers.
  const busy = new Map<Socket, number>();
  return {
    middleware(request, response, next) {
      const { socket } = request;
      if (stopping) {
        apiLogger.warn(
          new LogEvent(
            'http.request_dropped',
            { method: request.method ?? 'UNKNOWN' },
            'Request dropped: the API is shutting down',
          ),
        );
        if (!busy.has(socket)) {
          socket.destroy();
          return;
        }
        // Behind a running request, the connection is closed after that answer (below). Its
        // body is read and discarded: bytes still unread in the kernel turn the close into a
        // reset, which cuts the running answer short at a slow client.
        request.resume();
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
        // Closed fully once the answer is flushed: an answer whose headers left before the
        // signal announced keep-alive, and a client that keeps its side open may not hold the
        // connection, and with it the shutdown.
        if (stopping) socket.destroySoon();
      });
      next();
    },
    stop() {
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
    },
  };
}
