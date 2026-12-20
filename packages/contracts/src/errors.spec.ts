import { errorEnvelopeSchema } from './envelope.js';
import { ERROR_HTTP_STATUS, ErrorCode, errorCodeSchema, errorItemSchema } from './errors.js';

// The contract table: every code and the exact status it is returned with.
const EXPECTED_STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
  INVALID_CREDENTIALS: 401,
  EMAIL_NOT_VERIFIED: 403,
  PASSWORD_RESET_REQUIRED: 403,
  TOKEN_INVALID: 400,
  EMAIL_ALREADY_REGISTERED: 409,
  EMAIL_ALREADY_VERIFIED: 409,
  PASSWORD_ALREADY_SET: 409,
  PASSWORD_NOT_SET: 409,
  GOOGLE_ALREADY_LINKED: 409,
  GOOGLE_ACCOUNT_IN_USE: 409,
  RATE_LIMITED: 429,
  LAST_OWNER: 409,
  ALREADY_HAS_ROLE: 409,
  MEMBERSHIP_DEACTIVATED: 409,
  MEMBERSHIP_STATE_CONFLICT: 409,
  WORKSPACE_NOT_ACTIVE: 409,
  INVITATION_EMAIL_MISMATCH: 403,
  READMISSION_NOT_ALLOWED: 403,
  REVIEW_POLICY_LOCKED: 409,
  STATUS_LABEL_TAKEN: 409,
  BOARD_ARCHIVED: 409,
  BOARD_NOT_ARCHIVABLE: 409,
  BOARD_NOT_ARCHIVED: 409,
  OPERATION_EXPIRED: 400,
  OPERATION_ID_REUSED: 409,
  OPERATION_NOT_APPLIED: 409,
  ASSIGNMENT_INVALID: 409,
  CARD_TRANSITION_NOT_ALLOWED: 409,
  STALE_REFRESH: 409,
  STALE_FINAL: 409,
  CARD_UNDER_CASE: 409,
  DELETION_NOT_ALLOWED: 409,
  CARD_DELETION_PENDING: 409,
  CARD_BEING_DELETED: 409,
  DISPUTE_TARGET_INVALID: 409,
  EVIDENCE_INVALID: 400,
  CASE_ALREADY_CLAIMED: 409,
  CASE_CLOSED: 409,
  NOT_CASE_HANDLER: 403,
  TRANSFER_TARGET_INVALID: 409,
  PREVIEW_STALE: 409,
  RESOLUTION_NOT_APPLICABLE: 409,
  CONTEXT_INVALID: 400,
  CONTEXT_EXPIRED: 409,
  CARD_FIELDS_LOCKED: 409,
  CARD_UNCHANGED: 409,
  ASSIGNMENT_ON_HOLD: 409,
  REPLACEMENT_NOT_ALLOWED: 409,
  ORDER_STALE: 409,
  COMMENT_UNCHANGED: 409,
  FILE_TOO_LARGE: 413,
  FILE_TYPE_NOT_SUPPORTED: 415,
  ATTACHMENTS_LOCKED: 409,
  ATTACHMENT_LIMIT_REACHED: 409,
  ATTACHMENT_NOT_ACTIVE: 409,
  STORAGE_UNAVAILABLE: 503,
  UPLOAD_CAPACITY_REACHED: 503,
  DOWNLOAD_CAPACITY_REACHED: 503,
  UPLOAD_ATTEMPT_UNUSABLE: 409,
  RANGE_NOT_SATISFIABLE: 416,
  CLIENT_OUTDATED: 409,
};

const NEW_CODES = Object.keys(EXPECTED_STATUS).slice(5);

describe('error codes', () => {
  it('gives every code a status and no status to an unknown code', () => {
    expect(Object.keys(ERROR_HTTP_STATUS).sort()).toEqual(Object.keys(ErrorCode).sort());
    expect(errorCodeSchema.options.slice().sort()).toEqual(Object.keys(ErrorCode).sort());
  });

  it('returns each code with its listed status', () => {
    expect(ERROR_HTTP_STATUS).toEqual(EXPECTED_STATUS);
  });

  it.each(NEW_CODES)('accepts %s in an error item and an error envelope', (code) => {
    const item = { code, field: null, message: 'Fixed message' };
    expect(errorItemSchema.parse(item)).toEqual(item);
    const envelope = {
      data: null,
      errors: [item],
      code,
      status: ERROR_HTTP_STATUS[code as ErrorCode],
    };
    expect(errorEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it('rejects an unknown code in an error item and an error envelope', () => {
    const item = { code: 'UNKNOWN_CODE', field: null, message: 'Fixed message' };
    expect(errorItemSchema.safeParse(item).success).toBe(false);
    expect(
      errorEnvelopeSchema.safeParse({
        data: null,
        errors: [{ ...item, code: 'NOT_FOUND' }],
        code: 'UNKNOWN_CODE',
        status: 404,
      }).success,
    ).toBe(false);
  });
});
