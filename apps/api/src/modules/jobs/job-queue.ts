import { uuidv7 } from '../../common/ids/uuidv7';
import type { JobType, Prisma } from '../../generated/prisma/client';

// Durable jobs (System Design 4.7, ERD Job): a job is created in the caller's transaction, so it
// exists exactly when the business change it belongs to is committed. A plain function over the
// caller's transaction client; the time is database time (ADR-0001). The worker's JobRunner
// claims and runs the jobs.

/**
 * Identifiers only (ERD Job): a plain, flat object whose every key is a short name (a letter,
 * then letters and digits, at most 40 characters) and whose every value is a UUID.
 */
export type JobPayload = Readonly<Record<string, string>>;

export interface EnqueueJobInput {
  readonly type: JobType;
  readonly payload: JobPayload;
  /** Stable for one logical effect, built from identifiers only: 1 to 200 characters. */
  readonly idempotencyKey: string;
  /** How many times the job may run before it is DEAD: an integer from 1 to 2 147 483 647. */
  readonly maxAttempts: number;
  /** When the job is due; absent: at once (the database's now()). */
  readonly runAfter?: Date;
}

export interface EnqueuedJob {
  readonly id: string;
  /** False when a job with this idempotency key already existed; `id` is then that job's. */
  readonly created: boolean;
}

export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

/** The largest value the max_attempts column holds (a PostgreSQL integer). */
const MAX_ATTEMPTS_LIMIT = 2_147_483_647;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** JSON.stringify stores a plain object's own values, never what a toJSON returns. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A payload key is a short name such as authTokenId, never data. */
const PAYLOAD_KEY = /^[a-z][A-Za-z0-9]{0,39}$/;

// An email address or a link is neither a key name nor a UUID, and a token is not a UUID, so
// none can reach a payload through here. The messages name the field, never a value.
function assertValid(input: EnqueueJobInput): void {
  // Checked as unknown values: callers that bypass the types must not reach the table either.
  const payload: unknown = input.payload;
  const idempotencyKey: unknown = input.idempotencyKey;
  const { maxAttempts, runAfter } = input;
  // Not an array, a URL, a Date or a class instance: what is stored is what is checked here.
  if (!isPlainObject(payload)) {
    throw new TypeError('A job payload must be a plain object of identifiers.');
  }
  for (const [key, value] of Object.entries(payload)) {
    if (!PAYLOAD_KEY.test(key)) {
      throw new TypeError('A job payload key must be a short name of letters and digits.');
    }
    if (typeof value !== 'string' || !UUID.test(value)) {
      throw new TypeError('A job payload holds identifiers only: every value must be a UUID.');
    }
  }
  if (
    typeof idempotencyKey !== 'string' ||
    idempotencyKey.length < 1 ||
    idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw new RangeError(
      `A job idempotency key must be a string of 1 to ${String(MAX_IDEMPOTENCY_KEY_LENGTH)} characters.`,
    );
  }
  if (runAfter !== undefined && Number.isNaN(runAfter.getTime())) {
    throw new RangeError('A job runAfter must be a valid date.');
  }
  // Above the column's range PostgreSQL would reject the INSERT and abort the caller's
  // transaction.
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) {
    throw new RangeError(
      `A job needs maxAttempts as an integer from 1 to ${String(MAX_ATTEMPTS_LIMIT)}.`,
    );
  }
}

/**
 * Inserts a PENDING job that is due at `runAfter`, or at once (now()), in the caller's transaction. A
 * second call with the same idempotency key keeps the existing job and returns its ID with
 * `created: false`; its type and payload are not compared. Invalid input throws before any SQL.
 */
export async function enqueueJob(
  tx: Prisma.TransactionClient,
  input: EnqueueJobInput,
): Promise<EnqueuedJob> {
  assertValid(input);
  const id = uuidv7();
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts)
    VALUES (${id}::uuid, ${input.type}::job_type, ${JSON.stringify(input.payload)}::jsonb,
            'PENDING', ${input.idempotencyKey}, COALESCE(${input.runAfter ?? null}::timestamptz, now()),
            ${input.maxAttempts}::integer)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id`;
  if (inserted.length > 0) return { id, created: true };
  const [existing] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM jobs WHERE idempotency_key = ${input.idempotencyKey}`;
  if (existing === undefined) throw new Error('The job with this idempotency key disappeared.');
  return { id: existing.id, created: false };
}

// Here and not in the handler's file: a service that enqueues the job loads no SMTP transport.

/** How often a SEND_EMAIL job may run before it is DEAD. */
export const SEND_EMAIL_MAX_ATTEMPTS = 8;

/** The job that emails the token `authTokenId`; enqueue it in the transaction that issues it. */
export function authEmailJob(authTokenId: string): EnqueueJobInput {
  return {
    type: 'SEND_EMAIL',
    payload: { authTokenId },
    idempotencyKey: `send-email:${authTokenId}`,
    maxAttempts: SEND_EMAIL_MAX_ATTEMPTS,
  };
}

/** The job that emails the invitation `invitationId`; enqueue it in the transaction that issues it. */
export function invitationEmailJob(invitationId: string): EnqueueJobInput {
  return {
    type: 'SEND_EMAIL',
    payload: { invitationId },
    idempotencyKey: `send-email:invitation:${invitationId}`,
    maxAttempts: SEND_EMAIL_MAX_ATTEMPTS,
  };
}

/**
 * How often FINALIZE_CHANGE_WINDOW, CLEAN_RETAINED_FILE, CLEAN_UPLOAD_ATTEMPT, PURGE_CARD and
 * CHECK_DELETION_JOURNAL may run before they are DEAD.
 */
export const CHANGE_JOB_MAX_ATTEMPTS = 8;

/**
 * The job that closes the dispute window of the change `changeId` (System Design 4.8.1), due at the
 * verified deadline. The key carries the deadline: a finalizer that finds its change not yet due
 * schedules the next run while its own job still holds the key of the earlier deadline. The job
 * is due one millisecond late, because the deadline is a microsecond instant and a JavaScript date
 * holds milliseconds.
 */
export function finalizeChangeWindowJob(
  changeId: string,
  cardId: string,
  closesAt: Date,
): EnqueueJobInput {
  return {
    type: 'FINALIZE_CHANGE_WINDOW',
    payload: { changeId, cardId },
    idempotencyKey: `FINALIZE_CHANGE_WINDOW:${changeId}:${String(closesAt.getTime())}`,
    maxAttempts: CHANGE_JOB_MAX_ATTEMPTS,
    runAfter: new Date(closesAt.getTime() + 1),
  };
}

/**
 * The finalizer of the change `changeId` run again because the case `caseId` of its card closed:
 * a deletion request whose window ran out during a case waits for it, and the job of its deadline
 * is done and holds that key. The key carries the case, so each closure gets one; it is due at
 * once and holds the payload of every finalizer job.
 */
export function finalizeAfterCaseJob(
  changeId: string,
  cardId: string,
  caseId: string,
): EnqueueJobInput {
  return {
    type: 'FINALIZE_CHANGE_WINDOW',
    payload: { changeId, cardId },
    idempotencyKey: `FINALIZE_CHANGE_WINDOW:${changeId}:case:${caseId}`,
    maxAttempts: CHANGE_JOB_MAX_ATTEMPTS,
  };
}

/**
 * The job that expires the upload attempt `uploadAttemptId` of the card `cardId` and deletes its
 * temporary object, enqueued by the maintenance tick once the attempt's drain margin has passed.
 * The card is in the payload so that the card's purge finds the job.
 */
export function cleanUploadAttemptJob(uploadAttemptId: string, cardId: string): EnqueueJobInput {
  return {
    type: 'CLEAN_UPLOAD_ATTEMPT',
    payload: { uploadAttemptId, cardId },
    idempotencyKey: `CLEAN_UPLOAD_ATTEMPT:${uploadAttemptId}`,
    maxAttempts: CHANGE_JOB_MAX_ATTEMPTS,
  };
}

/**
 * The job that purges the retained file `attachmentId` once it is settled (System Design 5.4.3),
 * enqueued by `sourceId`: the removal change that became final, the case whose closure may have
 * released the file, or the dead job of a purge left unfinished, which the maintenance tick
 * replaces. The key names the source because a run that found the file still held succeeds with
 * no effect; a later closure must still get a job of its own, which the same key would make a
 * no-op.
 */
export function cleanRetainedFileJob(
  attachmentId: string,
  cardId: string,
  sourceId: string,
): EnqueueJobInput {
  return {
    type: 'CLEAN_RETAINED_FILE',
    payload: { attachmentId, cardId },
    idempotencyKey: `CLEAN_RETAINED_FILE:${attachmentId}:${sourceId}`,
    maxAttempts: CHANGE_JOB_MAX_ATTEMPTS,
  };
}

/**
 * The job that purges the card `cardId` (System Design 5.4.2), enqueued by the purge authorization
 * and run by the worker's PURGE_CARD handler. The payload holds the ID only: a job never carries
 * the card's contents. The maintenance tick enqueues it again for a job that ended DEAD, with that
 * job's ID in `deadJobId`: the plain key of a dead job would make the new one a no-op, and the
 * dead job's ID gives each replacement a key of its own.
 */
export function purgeCardJob(cardId: string, deadJobId?: string): EnqueueJobInput {
  return {
    type: 'PURGE_CARD',
    payload: { cardId },
    idempotencyKey:
      deadJobId === undefined ? `PURGE_CARD:${cardId}` : `PURGE_CARD:${cardId}:after:${deadJobId}`,
    maxAttempts: CHANGE_JOB_MAX_ATTEMPTS,
  };
}

/**
 * The deletion-journal check of the UTC day `day` (`YYYY-MM-DD`, from the database's clock),
 * enqueued by every maintenance round: the day in the key keeps it to one job a day however many
 * rounds run, and a missed day is simply not checked. The payload is empty: the job reads the
 * deletion records itself.
 */
export function checkDeletionJournalJob(day: string): EnqueueJobInput {
  return {
    type: 'CHECK_DELETION_JOURNAL',
    payload: {},
    idempotencyKey: `CHECK_DELETION_JOURNAL:${day}`,
    maxAttempts: CHANGE_JOB_MAX_ATTEMPTS,
  };
}
