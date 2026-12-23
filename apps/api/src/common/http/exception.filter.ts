import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ERROR_HTTP_STATUS, type ErrorCode, type ErrorEnvelope } from '@workaholyx/contracts';
import { ApiLogger, exceptionDetails } from '../logging/logger.module';
import { RequestValidationException } from '../validation/zod-validation.pipe';

/** The only codes a plain Nest HttpException maps to, by status; anything else is a 500. */
const GENERIC_CODES = ['VALIDATION_ERROR', 'UNAUTHENTICATED', 'FORBIDDEN', 'NOT_FOUND'] as const;

const MESSAGES = {
  VALIDATION_ERROR: 'Request validation failed',
  UNAUTHENTICATED: 'Authentication required',
  FORBIDDEN: 'Forbidden',
  NOT_FOUND: 'Not found',
  INTERNAL_ERROR: 'Internal server error',
  INVALID_CREDENTIALS: 'Invalid credentials',
  EMAIL_NOT_VERIFIED: 'Email address not verified',
  PASSWORD_RESET_REQUIRED: 'Password reset required',
  TOKEN_INVALID: 'Invalid or expired token',
  EMAIL_ALREADY_REGISTERED: 'Email address already registered',
  EMAIL_ALREADY_VERIFIED: 'Email address already verified',
  PASSWORD_ALREADY_SET: 'Password already set',
  PASSWORD_NOT_SET: 'No password set',
  GOOGLE_ALREADY_LINKED: 'Google account already linked',
  GOOGLE_ACCOUNT_IN_USE: 'Google account linked to another user',
  RATE_LIMITED: 'Too many requests',
  LAST_OWNER: 'An active owner must remain',
  ALREADY_HAS_ROLE: 'Role already held',
  MEMBERSHIP_DEACTIVATED: 'Membership deactivated',
  MEMBERSHIP_STATE_CONFLICT: 'Membership already in that state',
  WORKSPACE_NOT_ACTIVE: 'Workspace not active',
  INVITATION_EMAIL_MISMATCH: 'Invitation is for another email address',
  READMISSION_NOT_ALLOWED: 'Readmission requires an Organization Owner',
  REVIEW_POLICY_LOCKED: 'Review policy locked after the first card',
  STATUS_LABEL_TAKEN: 'Status label already in use',
  BOARD_ARCHIVED: 'Board archived',
  BOARD_NOT_ARCHIVABLE: 'Board has cards that are not final',
  BOARD_NOT_ARCHIVED: 'Board is not archived',
  OPERATION_EXPIRED: 'Operation ID outside the accepted time range',
  OPERATION_ID_REUSED: 'Operation ID already used for another request',
  OPERATION_NOT_APPLIED: 'Operation not applied; send it again with a new operation ID',
  ASSIGNMENT_INVALID: 'Assignment not allowed for this card',
  CARD_TRANSITION_NOT_ALLOWED: "Not allowed from the card's current status",
  STALE_REFRESH: 'The card changed since it was read; refresh it',
  STALE_FINAL: 'The change this command conflicts with is already settled; refresh the card',
  CARD_UNDER_CASE: 'The card has an open dispute case and cannot be changed',
  DELETION_NOT_ALLOWED:
    'The card cannot be deleted: only a never-started To Do card without an active request can',
  CARD_DELETION_PENDING: 'The card has a pending deletion request and cannot be changed',
  CARD_BEING_DELETED: 'The card is being permanently deleted and cannot be changed',
  DISPUTE_TARGET_INVALID: 'This change cannot be disputed',
  EVIDENCE_INVALID: 'The evidence does not belong to this card',
  CASE_ALREADY_CLAIMED: 'The case already has a handler',
  CASE_CLOSED: 'The case is closed',
  NOT_CASE_HANDLER: 'Only the handler of the case may do this',
  TRANSFER_TARGET_INVALID: 'The case can only be transferred to another active Workspace Owner',
  PREVIEW_STALE: 'The case changed since the preview; preview the decision again',
  RESOLUTION_NOT_APPLICABLE: 'This outcome cannot be applied to the objection',
  CONTEXT_INVALID: 'The observed context is not valid; read the card again',
  CONTEXT_EXPIRED: 'The observed context is too old; read the card again',
  CARD_FIELDS_LOCKED: "The card's fields cannot be edited in its current status",
  CARD_UNCHANGED: 'The edit changes no field of the card',
  ASSIGNMENT_ON_HOLD: 'An assignment of the card is on hold',
  REPLACEMENT_NOT_ALLOWED: 'The assignment is not on hold and cannot be replaced',
  ORDER_STALE: 'The board order has changed; refresh it',
  COMMENT_UNCHANGED: 'The edit does not change the comment',
  FILE_TOO_LARGE: 'The file is larger than 10 MB',
  FILE_TYPE_NOT_SUPPORTED:
    'The file format is not supported; supported formats: PDF, DOCX, TXT, XLSX, CSV, PNG, JPG/JPEG, WEBP, PPTX',
  ATTACHMENTS_LOCKED: "Files cannot be added or removed in the card's current status",
  ATTACHMENT_LIMIT_REACHED: 'The card already has five files',
  ATTACHMENT_NOT_ACTIVE: 'The file is no longer active; refresh the card',
  STORAGE_UNAVAILABLE: 'File storage is unavailable; try again',
  UPLOAD_CAPACITY_REACHED: 'Too many uploads at once; try again shortly',
  DOWNLOAD_CAPACITY_REACHED: 'Too many downloads at once; try again shortly',
  UPLOAD_ATTEMPT_UNUSABLE: 'The upload can no longer be added; upload the file again',
  RANGE_NOT_SATISFIABLE: 'The requested range cannot be served',
  CLIENT_OUTDATED:
    'This version of the app is no longer supported. Save or copy your draft, then reload.',
} as const satisfies Record<ErrorCode, string>;

/**
 * Answers with a contract error code: the envelope's code is this code, its status is the code's
 * contract status and its message is fixed per code. Every non-generic code needs it: a plain
 * HttpException maps only 400, 401, 403 and 404 to the generic codes and every other status,
 * 429 included, to a 500. `field` is the path of the input the refusal is about, for
 * `errors[].field`; it names a field of the request, never a value.
 */
export class ApiException extends HttpException {
  constructor(
    readonly code: ErrorCode,
    readonly field: string | null = null,
  ) {
    super(code, ERROR_HTTP_STATUS[code]);
  }
}

/**
 * The refusals of the global JSON and form parsers whose error type names the part of the request
 * at fault: a body over the limit (413, after reading it off), an unknown content coding or a
 * charset they do not read (415). Each is the client's input, so it answers 400, not a 500.
 */
const PARSER_REFUSALS: Readonly<Record<string, RequestValidationException>> = {
  'entity.too.large': new RequestValidationException([
    { code: 'VALIDATION_ERROR', field: 'body', message: 'The request body is too large' },
  ]),
  'encoding.unsupported': new RequestValidationException([
    {
      code: 'VALIDATION_ERROR',
      field: 'headers.content-encoding',
      message: 'The content coding of the request body is not supported',
    },
  ]),
  'charset.unsupported': new RequestValidationException([
    {
      code: 'VALIDATION_ERROR',
      field: 'headers.content-type',
      message: 'The charset of the request body is not supported',
    },
  ]),
};

/** Any other 413 or 415 of the parsers (too many form parameters, say) is about the body. */
const OTHER_PARSER_REFUSAL = new RequestValidationException([
  { code: 'VALIDATION_ERROR', field: 'body', message: 'The request body cannot be accepted' },
]);

/**
 * The 400 for a parser refusal `exception` wraps: a 413 or 415 whose cause, the parser's error
 * kept by the Express adapter, carries the parser's error type. An unlisted type still answers 400
 * about the body; a 413 or 415 thrown by application code has no such cause and stays a 500.
 */
function parserRefusal(exception: unknown): RequestValidationException | undefined {
  if (!(exception instanceof HttpException) || exception instanceof ApiException) return undefined;
  const status = exception.getStatus();
  if (status !== 413 && status !== 415) return undefined;
  const { type } = (exception.cause ?? {}) as { type?: unknown };
  if (typeof type !== 'string') return undefined;
  return Object.hasOwn(PARSER_REFUSALS, type) ? PARSER_REFUSALS[type] : OTHER_PARSER_REFUSAL;
}

/** Produces safe HTTP errors; never forwards an exception's message, body, stack or cause. */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter<unknown> {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly logger: ApiLogger,
  ) {}

  catch(thrown: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') throw thrown;
    const exception = parserRefusal(thrown) ?? thrown;

    let code: ErrorCode = 'INTERNAL_ERROR';
    if (exception instanceof ApiException) {
      // A code outside the table (a cast, a non-null assertion) would otherwise answer 200.
      code = Object.hasOwn(ERROR_HTTP_STATUS, exception.code) ? exception.code : 'INTERNAL_ERROR';
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      code = GENERIC_CODES.find((key) => ERROR_HTTP_STATUS[key] === status) ?? 'INTERNAL_ERROR';
    }
    const status = ERROR_HTTP_STATUS[code];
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
          : [
              {
                code,
                field: exception instanceof ApiException ? exception.field : null,
                message: MESSAGES[code],
              },
            ],
      code,
      status,
    };
    this.adapterHost.httpAdapter.reply(host.switchToHttp().getResponse<unknown>(), body, status);
  }
}
