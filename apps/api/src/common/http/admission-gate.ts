import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { apiLogger, LogEvent } from '../logging/logger.module';

/** How long a connection may go on sending after its last answer has left, before it is cut. */
const LINGER_MS = 2_000;

/**
 * Closes a connection without cutting its last answer. A close with bytes of the client unread, or
 * still on their way, is a reset, and a reset throws away what the client has not received yet. So
 * our side ends first, what still arrives is read and discarded, and the connection is gone when
 * the client closes too. One that does not may hold the shutdown for LINGER_MS, counted from the
 * moment the kernel has taken the last byte. That is not the moment the client has it: when the
 * process ends its container, what the kernel still holds for a slow client is lost.
 */
function closeGently(socket: Socket): void {
  if (socket.writableEnded) return;
  socket.end(() => {
    if (socket.destroyed) return;
    const limit = setTimeout(() => socket.destroy(), LINGER_MS);
    socket.once('close', () => {
      clearTimeout(limit);
    });
  });
}

/**
 * Reads and discards what a connection still sends, without parsing it: Node keeps every request
 * it parses until the connection closes, so a client that sends them without end would fill the
 * memory.
 */
function discardRest(socket: Socket): void {
  // Node's own listeners. The one for `end` takes a request it has parsed in part for an error,
  // and destroys the connection.
  socket.removeAllListeners('data').removeAllListeners('end');
  socket.on('data', () => undefined);
  // Node pauses the connection while the answer waits for a slow client, and until now read it
  // without the stream. The stream believes that a read is under way, so `resume()` starts none;
  // an empty push ends that read.
  socket.push('');
  socket.once('end', () => socket.end());
}

/**
 * Keeps `sockets` out of `closeIdleConnections()`, which `server.close()` runs. It destroys every
 * connection whose answer was handed over, also one whose last bytes wait for a slow client, and
 * one that closes gently.
 */
function spare(sockets: readonly Socket[], server: Server): void {
  const closeIdleConnections = server.closeIdleConnections.bind(server);
  server.closeIdleConnections = () => {
    for (const socket of sockets) socket.destroy = () => socket;
    try {
      closeIdleConnections();
    } finally {
      // Back to the method of the class.
      for (const socket of sockets) Reflect.deleteProperty(socket, 'destroy');
    }
  };
}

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
  const running = new Map<ServerResponse, Socket>();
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
        if (!busy.has(socket) && !socket.writableEnded) {
          socket.destroy();
          return;
        }
        // Behind a running answer, or one that has just ended: the connection closes gently (below).
        request.resume();
        discardRest(socket);
        return;
      }
      running.set(response, socket);
      busy.set(socket, (busy.get(socket) ?? 0) + 1);
      response.on('close', () => {
        running.delete(response);
        const left = (busy.get(socket) ?? 1) - 1;
        if (left > 0) {
          busy.set(socket, left);
          return;
        }
        busy.delete(socket);
        // An answer whose headers left before the signal announced keep-alive.
        if (stopping) closeGently(socket);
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
      const last = new Map<Socket, ServerResponse>();
      for (const [response, socket] of running) last.set(socket, response);
      const answering = [...last.keys()];
      // Node calls this by itself after an answer with `Connection: close`, and its own version
      // closes at once.
      for (const socket of answering) {
        socket.destroySoon = () => {
          closeGently(socket);
        };
      }
      // Node keeps the server on each of its connections; the types do not say so.
      const { server } = (answering[0] ?? {}) as { server?: Server };
      if (server !== undefined) spare(answering, server);
      // Only the last answer of a connection: Node sends none behind one that says so.
      for (const response of last.values()) {
        if (!response.headersSent) response.setHeader('Connection', 'close');
      }
    },
  };
}
