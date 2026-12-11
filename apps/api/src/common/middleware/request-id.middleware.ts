import type { IncomingMessage, ServerResponse } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { pinoHttp } from 'pino-http';
import { uuidv7 } from '../ids/uuidv7';
import { ApiLogger, requestContext } from '../logging/logger.module';

export const REQUEST_ID_HEADER = 'X-Request-Id';

// An incoming ID is only ever adopted from a trusted proxy, and only if it is short and plain.
// Duplicate headers reach Node joined by a comma, which this pattern rejects.
const ACCEPTED_ID = /^[A-Za-z0-9._-]{8,64}$/;

// Route templates of the health probes. The API sets no global prefix, so these are the
// templates the health controller declares.
const PROBE_ROUTES: ReadonlySet<string> = new Set(['/health/live', '/health/ready']);

export interface RequestIdOptions {
  /**
   * Exact IP addresses of proxies whose incoming request ID is trusted, compared with the
   * address of the TCP peer. Empty (the default) trusts no incoming header. No source is
   * configured yet: the deployment topology decides it.
   */
  readonly trustedProxies?: readonly string[];
}

type Outcome = 'OK' | 'CLIENT_ERROR' | 'SERVER_ERROR' | 'ABORTED';

interface RoutedRequest extends IncomingMessage {
  route?: { path?: unknown };
}

/** `::ffff:10.0.0.1` and `10.0.0.1` name the same peer. */
export function normalizeAddress(address: string): string {
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

function resolveRequestId(req: IncomingMessage, trusted: ReadonlySet<string>): string {
  const incoming = req.headers['x-request-id'];
  const peer = req.socket.remoteAddress;
  if (
    typeof incoming === 'string' &&
    peer !== undefined &&
    trusted.has(normalizeAddress(peer)) &&
    ACCEPTED_ID.test(incoming)
  ) {
    return incoming;
  }
  return uuidv7();
}

function outcomeOf(res: ServerResponse): Outcome {
  if (!res.writableFinished) return 'ABORTED';
  if (res.statusCode >= 500) return 'SERVER_ERROR';
  if (res.statusCode >= 400) return 'CLIENT_ERROR';
  return 'OK';
}

/** The route template the code declared (for example `/cards/:id`), never the request URL. */
function routeTemplate(req: IncomingMessage): string | null {
  const path = (req as RoutedRequest).route?.path;
  return typeof path === 'string' ? path : null;
}

/**
 * A health probe (GET or HEAD on a probe route template) that answered below 500 is logged at
 * debug, so polling healthchecks do not fill the info log. A probe answering 5xx, failing or
 * aborted by the client stays at info, like every other request.
 */
function completionLevel(
  req: IncomingMessage,
  res: ServerResponse,
  error?: Error,
): 'debug' | 'info' {
  const route = routeTemplate(req);
  const probe =
    (req.method === 'GET' || req.method === 'HEAD') && route !== null && PROBE_ROUTES.has(route);
  const answered = error === undefined && res.writableFinished && res.statusCode < 500;
  return probe && answered ? 'debug' : 'info';
}

function completionMessage(req: IncomingMessage, res: ServerResponse): string {
  return res.writableFinished ? 'HTTP request completed' : 'HTTP request aborted';
}

/**
 * The only fields of the completion line. Everything else on the request (URL, query,
 * headers, body, peer address) and any error on the response is deliberately not read.
 */
function completionFields(
  req: IncomingMessage,
  res: ServerResponse,
  logged: { responseTime: number },
): Record<string, unknown> {
  return {
    method: req.method,
    route: routeTemplate(req),
    status: res.statusCode,
    outcome: outcomeOf(res),
    durationMs: logged.responseTime,
  };
}

/**
 * Gives every request an ID, returns it in the `X-Request-Id` header, makes ApiLogger lines
 * carry it, and logs one completion line. The ID is a header only, never an envelope field.
 */
export function createRequestIdMiddleware(
  logger: ApiLogger,
  options: RequestIdOptions = {},
): (req: IncomingMessage, res: ServerResponse, next: () => void) => void {
  const trusted = new Set((options.trustedProxies ?? []).map(normalizeAddress));
  const httpLog = pinoHttp({
    logger: logger.child({ event: 'http.request' }),
    // Bind only the request ID to the per-request logger: no `req`/`res` objects.
    quietReqLogger: true,
    quietResLogger: true,
    wrapSerializers: false,
    serializers: { req: () => undefined },
    customAttributeKeys: { reqId: 'requestId' },
    customLogLevel: completionLevel,
    customSuccessMessage: completionMessage,
    customErrorMessage: completionMessage,
    customSuccessObject: (req, res, logged: { responseTime: number }) =>
      completionFields(req, res, logged),
    customErrorObject: (req, res, _error, logged: { responseTime: number }) =>
      completionFields(req, res, logged),
  });
  return (req, res, next) => {
    const requestId = resolveRequestId(req, trusted);
    req.id = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);
    requestContext.run({ requestId }, () => {
      httpLog(req, res, next);
    });
  };
}

/**
 * Registers the middleware directly on the HTTP server, ahead of the body parser, so that
 * responses to unparsable requests carry the header too. Call before the app starts.
 */
export function registerRequestId(app: INestApplication, options?: RequestIdOptions): void {
  app.use(createRequestIdMiddleware(app.get(ApiLogger), options));
}
