// Enqueue a durable job inside the caller's transaction (System Design §4.7,
// ADR-0001): the job commits or rolls back with the change that needs it.
import type { JobType } from '../generated/prisma/client.js';
import { TUNING_VALUES_V1 } from '../config/tuning-values.js';
import type { Transaction } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import {
  assertIdentifiersOnly,
  JOB_PAYLOAD_SCHEMAS,
  JobPayloadError,
  type JobPayloadSchemas,
} from './job-payloads.js';

export interface EnqueueJobInput {
  readonly type: JobType;
  readonly payload: unknown;
  /**
   * Unique per job: a retry of the same enqueue returns the first job. Built
   * from the job type and identifiers only, for example `SEND_EMAIL:AUTH_TOKEN:<tokenId>`.
   */
  readonly idempotencyKey: string;
  /** Earliest run time; absent means now (the database clock, ADR-0001). */
  readonly runAfter?: Date;
  readonly maxAttempts?: number;
}

export interface EnqueuedJob {
  readonly id: string;
  /** `false` when a job with this idempotency key already existed. */
  readonly created: boolean;
}

export interface EnqueueJobOptions {
  /** Replaced only by tests; production code uses JOB_PAYLOAD_SCHEMAS. */
  readonly schemas?: JobPayloadSchemas;
}

/** The job type has no registered payload schema. */
export class UnknownJobTypeError extends Error {
  override readonly name = 'UnknownJobTypeError';
}

/** The idempotency key exists with a different type or payload. */
export class JobIdempotencyMismatchError extends Error {
  override readonly name = 'JobIdempotencyMismatchError';
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_:.-]{1,200}$/;

/**
 * Validates the payload against its type's schema and inserts a PENDING job in
 * `tx`. When the idempotency key already exists, returns that job instead
 * (`created: false`) without changing it; a different type or payload under
 * the same key throws. A concurrent enqueue of the same key waits for the
 * other transaction and then sees its job (ON CONFLICT, not a caught error, so
 * the caller's transaction is never aborted: ERR-009).
 */
export async function enqueueJob(
  tx: Transaction,
  input: EnqueueJobInput,
  options: EnqueueJobOptions = {},
): Promise<EnqueuedJob> {
  const schema = (options.schemas ?? JOB_PAYLOAD_SCHEMAS)[input.type];
  if (schema === undefined) {
    throw new UnknownJobTypeError(`No payload schema is registered for job type ${input.type}`);
  }
  const parsed = schema.safeParse(input.payload);
  if (!parsed.success) {
    // Paths and codes only: an issue message could quote the rejected value.
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}:${i.code}`);
    throw new JobPayloadError(`Invalid ${input.type} payload (${issues.join(', ')})`);
  }
  assertIdentifiersOnly(parsed.data);
  if (!IDEMPOTENCY_KEY.test(input.idempotencyKey)) {
    throw new JobPayloadError(`Invalid ${input.type} idempotency key format`);
  }
  const maxAttempts = input.maxAttempts ?? TUNING_VALUES_V1.jobRunner.defaultMaxAttempts;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive integer');
  }

  const payload = JSON.stringify(parsed.data);
  const inserted = await tx.db.$queryRaw<{ id: string }[]>`
    INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts)
    VALUES (
      ${uuidv7()}::uuid, ${input.type}::job_type, ${payload}::jsonb, 'PENDING'::job_status,
      ${input.idempotencyKey}, COALESCE(${input.runAfter ?? null}::timestamptz, now()), ${maxAttempts}
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id::text`;
  const created = inserted[0];
  if (created !== undefined) return { id: created.id, created: true };

  const existing = await tx.db.$queryRaw<{ id: string; same: boolean }[]>`
    SELECT id::text, (type = ${input.type}::job_type AND payload = ${payload}::jsonb) AS same
    FROM jobs WHERE idempotency_key = ${input.idempotencyKey}`;
  const first = existing[0];
  if (first === undefined) {
    // Unreachable: ON CONFLICT found the key, and jobs are not deleted within B1.
    throw new Error('The conflicting job disappeared');
  }
  if (!first.same) {
    throw new JobIdempotencyMismatchError(
      `Idempotency key already used by a different ${input.type} job`,
    );
  }
  return { id: first.id, created: false };
}
