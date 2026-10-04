import {
  type AccountLimits,
  createLoginRequestSchema,
  createPasswordAddRequestSchema,
  createPasswordChangeRequestSchema,
  createPasswordResetConfirmSchema,
  createPasswordResetRequestSchema,
  createRegisterRequestSchema,
  googleLinkCompleteRequestSchema,
  googleSignInRequestSchema,
  verifyEmailRequestSchema,
} from '@workaholyx/contracts';

import { CONFIGURED_VALUES_V1 } from '../config/configured-values.js';
import { TUNING_VALUES_V1 } from '../config/tuning-values.js';
import { schemaDto } from '../http/schema-dto.js';

/**
 * The bounds of the account request schemas: the user name from System Design
 * §6.2, the email and password bounds from the tuning values (B1.5, B1.6).
 * Read from the V1 constants at module load, not through the providers,
 * because a `schemaDto` class needs its schema when the controller is
 * declared (the same reason `enqueueJob` reads `TUNING_VALUES_V1`).
 */
export const ACCOUNT_LIMITS: AccountLimits = Object.freeze({
  nameMaxLength: CONFIGURED_VALUES_V1.textLimits.userName,
  emailMaxLength: TUNING_VALUES_V1.account.emailMaxLength,
  passwordMinLength: TUNING_VALUES_V1.password.minLength,
  passwordMaxLength: TUNING_VALUES_V1.password.maxLength,
});

export class RegisterBody extends schemaDto(createRegisterRequestSchema(ACCOUNT_LIMITS)) {}
export class VerifyEmailBody extends schemaDto(verifyEmailRequestSchema) {}
export class LoginBody extends schemaDto(createLoginRequestSchema(ACCOUNT_LIMITS)) {}
export class PasswordResetRequestBody extends schemaDto(
  createPasswordResetRequestSchema(ACCOUNT_LIMITS),
) {}
export class PasswordResetConfirmBody extends schemaDto(
  createPasswordResetConfirmSchema(ACCOUNT_LIMITS),
) {}
export class PasswordChangeBody extends schemaDto(
  createPasswordChangeRequestSchema(ACCOUNT_LIMITS),
) {}
export class GoogleSignInBody extends schemaDto(googleSignInRequestSchema) {}
export class PasswordAddBody extends schemaDto(createPasswordAddRequestSchema(ACCOUNT_LIMITS)) {}
export class GoogleLinkCompleteBody extends schemaDto(googleLinkCompleteRequestSchema) {}
