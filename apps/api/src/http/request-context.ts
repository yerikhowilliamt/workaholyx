import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';

import { LOG_SERIALIZERS } from '../logging/root-logger.js';
import { assignRequestId, REQUEST_ID_HEADER, requestIdOf } from './request-id.js';
import { errorCodeOf } from './request-outcome.js';

type Middleware = (request: IncomingMessage, response: ServerResponse, next: () => void) => void;

/**
 * First middleware of every HTTP request (mounted before the body parser, so
 * a request the body parser rejects is covered too): assigns the request ID,
 * echoes it in the `x-request-id` response header, gives the request a logger
 * whose every line carries `requestId`, and logs one completion line with the
 * method, path, status, `errorCode` (the envelope code of a failed request)
 * and `responseTime` in milliseconds.
 */
export function createRequestContextMiddleware(
  root: Logger,
  trustedProxyAddresses: readonly string[],
): Middleware {
  const httpLogger = pinoHttp({
    logger: root,
    genReqId: (request) => requestIdOf(request),
    customAttributeKeys: { reqId: 'requestId' },
    // Lines logged during the request carry only the ID; the completion line adds `req`.
    quietReqLogger: true,
    serializers: LOG_SERIALIZERS,
    customLogLevel: (_request, response, error) =>
      error !== undefined || response.statusCode >= 500 ? 'error' : 'info',
    customSuccessObject: (request, _response, value: object) => withErrorCode(request, value),
    customErrorObject: (request, _response, _error, value: object) => withErrorCode(request, value),
  });

  return (request, response, next) => {
    response.setHeader(REQUEST_ID_HEADER, assignRequestId(request, trustedProxyAddresses));
    httpLogger(request, response, next);
  };
}

function withErrorCode(request: IncomingMessage, value: object): object {
  const errorCode = errorCodeOf(request);
  return errorCode === undefined ? value : { ...value, errorCode };
}
