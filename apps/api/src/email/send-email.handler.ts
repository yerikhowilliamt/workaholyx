// SEND_EMAIL (B1.4, System Design §4.7, §8.1). The payload holds only a row
// ID. The handler re-reads the row, sends nothing when the email is no longer
// wanted (the job still succeeds), and otherwise re-derives the token from the
// row, so every attempt of the job sends a byte-identical link. Idempotent by
// contract (job-handler.ts): a duplicate delivery after a lost result is
// possible, and carries the same link and Message-ID.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import { CONFIGURED_VALUES, ENVIRONMENT } from '../config/config.module.js';
import type { ConfiguredValues } from '../config/configured-values.js';
import type { Environment } from '../config/environment.js';
import { PRISMA_CLIENT } from '../database/database.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import type { AuthTokenPurpose } from '../generated/prisma/client.js';
import { TokenDerivation, verifierOf, verifiersEqual } from '../identity/token-derivation.js';
import { type JobContext, type JobHandler, JobHandlerRegistry } from '../jobs/job-handler.js';
import { sendEmailPayloadSchema } from '../jobs/job-payloads.js';
import {
  authTokenEmail,
  authTokenLink,
  describeDuration,
  isEmailedTokenPurpose,
} from './auth-token-email.js';
import { EMAIL_TRANSPORT, type EmailTransport } from './email-transport.js';

/**
 * The re-derived token does not match the row's verifier: the key behind the
 * row's version changed. Sending would deliver a link that cannot work.
 */
export class TokenVerifierMismatchError extends Error {
  override readonly name = 'TokenVerifierMismatchError';
}

interface TokenRow {
  id: string;
  purpose: AuthTokenPurpose;
  token_verifier: Uint8Array;
  token_key_version: number;
  consumed: boolean;
  expired: boolean;
  email: string | null;
}

@Injectable()
export class SendEmailHandler implements JobHandler, OnModuleInit {
  readonly type = 'SEND_EMAIL' as const;
  private readonly logger = new Logger(SendEmailHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    @Inject(PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(EMAIL_TRANSPORT) private readonly transport: EmailTransport,
    private readonly tokens: TokenDerivation,
    @Inject(ENVIRONMENT) private readonly environment: Environment,
    @Inject(CONFIGURED_VALUES) private readonly configured: ConfiguredValues,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async handle(job: JobContext): Promise<void> {
    // AUTH_TOKEN is the only kind so far; B1.20 dispatches on `kind` when it
    // adds INVITATION.
    const payload = sendEmailPayloadSchema.parse(job.payload);
    await this.sendAuthToken(job, payload.tokenId);
  }

  private async sendAuthToken(job: JobContext, rowId: string): Promise<void> {
    // Validity is read with the database clock (ADR-0001).
    const rows = await this.db.$queryRaw<TokenRow[]>`
      SELECT t.id::text AS id, t.purpose, t.token_verifier, t.token_key_version,
             t.consumed_at IS NOT NULL AS consumed, t.expires_at <= now() AS expired,
             u.email::text AS email
      FROM auth_tokens t LEFT JOIN users u ON u.id = t.user_id
      WHERE t.id = ${rowId}::uuid`;
    const row = rows[0];
    const email = row?.email ?? null;
    const purpose = row?.purpose;
    const skipReason =
      row === undefined
        ? 'row_missing'
        : row.consumed
          ? 'consumed'
          : row.expired
            ? 'expired'
            : email === null
              ? 'user_missing'
              : undefined;
    if (row === undefined || email === null || skipReason !== undefined) {
      // Not an error: the email is no longer wanted. (The field is not named
      // `reason`: the redaction list hides every key ending in it.) The link, if one was
      // already delivered, is refused again when it is used (§4.7).
      this.logger.log({ jobId: job.id, skip: skipReason }, 'Email not sent');
      return;
    }
    if (purpose === undefined || !isEmailedTokenPurpose(purpose)) {
      // GOOGLE_LINK tokens are derived the same way but never emailed (B1.13).
      this.logger.warn({ jobId: job.id, skip: 'not_emailed' }, 'Email not sent');
      return;
    }

    const token = this.tokens.deriveToken(row.token_key_version, purpose, row.id);
    if (!verifiersEqual(verifierOf(token), row.token_verifier)) {
      throw new TokenVerifierMismatchError('The derived token does not match the stored verifier');
    }
    const validFor = describeDuration(
      purpose === 'EMAIL_VERIFICATION'
        ? this.configured.tokens.emailVerificationMs
        : this.configured.tokens.passwordResetMs,
    );
    await this.transport.send(
      authTokenEmail({
        jobId: job.id,
        to: email,
        purpose,
        link: authTokenLink(this.environment.appBaseUrl, purpose, token),
        validFor,
        from: this.environment.mail.from,
      }),
    );
    this.logger.log({ jobId: job.id, attempt: job.attempt }, 'Email sent');
  }
}
