import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { ErrorCode, ErrorEnvelope, FieldIssue } from '@workaholyx/contracts';

import { requestIdOf } from './request-id.js';
import { RequestValidationError } from './request-validation.error.js';

interface Mapped {
  status: number;
  code: ErrorCode;
  message: string;
  details: readonly FieldIssue[];
}

/**
 * Global filter: every error response is one `ErrorEnvelope`
 * (`@workaholyx/contracts`). Messages are fixed per code, so no internal detail
 * (exception message, stack, SQL) reaches the client; a server error is logged
 * with its stack instead.
 */
@Catch()
export class ErrorEnvelopeFilter implements ExceptionFilter {
  private readonly logger = new Logger(ErrorEnvelopeFilter.name);

  constructor(private readonly adapterHost: HttpAdapterHost) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request: object = http.getRequest();
    const requestId = requestIdOf(request);
    const { status, code, message, details } = map(exception);
    if (status >= 500) {
      this.logger.error(
        `Unhandled error (requestId ${requestId})`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }
    const envelope: ErrorEnvelope = { code, message, details: [...details], requestId };
    this.adapterHost.httpAdapter.reply(http.getResponse(), envelope, status);
  }
}

function map(exception: unknown): Mapped {
  if (exception instanceof RequestValidationError) {
    return {
      status: HttpStatus.BAD_REQUEST,
      code: 'VALIDATION_FAILED',
      message: 'The request is invalid.',
      details: exception.issues,
    };
  }
  const status =
    exception instanceof HttpException ? exception.getStatus() : clientErrorStatus(exception);
  if (status === 404) {
    return {
      status,
      code: 'NOT_FOUND',
      message: 'The requested resource was not found.',
      details: [],
    };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return {
      status,
      code: 'MALFORMED_REQUEST',
      message: 'The request could not be read.',
      details: [],
    };
  }
  return {
    // A deliberate 5xx (for example 503) keeps its status; anything else is a 500.
    status: status !== undefined && status >= 500 && status < 600 ? status : 500,
    code: 'INTERNAL_ERROR',
    message: 'An unexpected error occurred.',
    details: [],
  };
}

/**
 * The status of a client error raised before routing by Express middleware
 * (body-parser: 413 body too large, 415 unsupported content encoding, ...).
 * These are `http-errors` objects, not `HttpException`s: Nest converts only
 * `SyntaxError` and `URIError` itself (ERR-011). `expose` marks a status the
 * library considers safe to show the client.
 */
function clientErrorStatus(exception: unknown): number | undefined {
  if (typeof exception !== 'object' || exception === null) return undefined;
  const { status, expose } = exception as { status?: unknown; expose?: unknown };
  return typeof status === 'number' && status >= 400 && status < 500 && expose === true
    ? status
    : undefined;
}
