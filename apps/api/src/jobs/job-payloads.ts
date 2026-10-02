// Job payload schemas, one per job type that can be enqueued. They live in the
// Jobs module so a handler and its enqueue sites share one definition (B1.2).
// A payload carries identifiers only (ERD §2.7, System Design §8.1: mail jobs
// carry the token row ID, never the token); the handler re-reads current state.
import { z } from 'zod';

import type { JobType } from '../generated/prisma/client.js';

/**
 * The payload schema of each job type that can be enqueued. A type that is
 * absent cannot be enqueued yet. Every schema must reject unknown keys
 * (`z.strictObject`), so a caller cannot smuggle extra data into a job.
 */
export type JobPayloadSchemas = Readonly<Partial<Record<JobType, z.ZodType>>>;

/**
 * SEND_EMAIL (B1.4): one variant per kind of email. `AUTH_TOKEN` carries only
 * the token row ID; the worker re-derives the link from the row (D-21). B1.20
 * adds `INVITATION` as a second variant.
 */
export const sendEmailPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('AUTH_TOKEN'), tokenId: z.uuid() }),
]);
export type SendEmailPayload = z.infer<typeof sendEmailPayloadSchema>;

export const JOB_PAYLOAD_SCHEMAS: JobPayloadSchemas = {
  SEND_EMAIL: sendEmailPayloadSchema,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A discriminator such as `kind: 'AUTH_TOKEN'`. */
const LITERAL = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A payload that is not a flat object of identifiers. Carries no value. */
export class JobPayloadError extends Error {
  override readonly name = 'JobPayloadError';
}

/**
 * Defense in depth on top of the per-type schema: the stored payload must be a
 * flat object whose values are lowercase UUIDs or UPPER_SNAKE literals. A
 * token, an email address or free text cannot pass.
 */
export function assertIdentifiersOnly(
  payload: unknown,
): asserts payload is Readonly<Record<string, string>> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new JobPayloadError('A job payload must be an object');
  }
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value !== 'string' || !(UUID.test(value) || LITERAL.test(value))) {
      throw new JobPayloadError(`Job payload field "${key}" is not an identifier`);
    }
  }
}
