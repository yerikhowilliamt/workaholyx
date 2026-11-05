import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { ERROR_HTTP_STATUS, ErrorCode, ErrorEnvelope } from '@workaholyx/contracts';
import { ApiLogger, exceptionDetails } from '../logging/logger.module';
import { RequestValidationException } from '../validation/zod-validation.pipe';

// Type-only contracts imports disappear from the build. This table must match every
// contract code and its exact status; adding or changing one fails typecheck here.
const HTTP_STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
} as const satisfies typeof ERROR_HTTP_STATUS;

const MESSAGES = {
  VALIDATION_ERROR: 'Request validation failed',
  UNAUTHENTICATED: 'Authentication required',
  FORBIDDEN: 'Forbidden',
  NOT_FOUND: 'Not found',
  INTERNAL_ERROR: 'Internal server error',
} as const satisfies Record<ErrorCode, string>;

/** Produces safe HTTP errors; never forwards an exception's message, body, stack or cause. */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter<unknown> {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly logger: ApiLogger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') throw exception;

    let code: ErrorCode = 'INTERNAL_ERROR';
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      code =
        (Object.keys(HTTP_STATUS) as ErrorCode[]).find((key) => HTTP_STATUS[key] === status) ??
        'INTERNAL_ERROR';
    }
    const status = HTTP_STATUS[code];
    this.logger.write(
      status === 500 ? 'error' : 'warn',
      { event: 'http.exception', code, status, error: exceptionDetails(exception) },
      'HTTP request failed',
    );
    const body: ErrorEnvelope = {
      data: null,
      errors:
        exception instanceof RequestValidationException
          ? [...exception.errors]
          : [{ code, field: null, message: MESSAGES[code] }],
      code,
      status,
    };
    this.adapterHost.httpAdapter.reply(host.switchToHttp().getResponse<unknown>(), body, status);
  }
}
