// Claim a bounded batch of due jobs in one short transaction (System Design
// §4.7, §4.8.3 "Jobs"): rows are taken FOR UPDATE SKIP LOCKED, so concurrent
// workers split the work instead of waiting on each other, then marked RUNNING
// with a lease and a new generation, and the transaction commits before any
// handler runs.
import type { JobType } from '../generated/prisma/client.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type TransactionOptions } from '../database/transaction.js';

export interface ClaimOptions {
  /** Maximum number of jobs to claim. */
  readonly limit: number;
  /** Written to `lease_owner`. */
  readonly workerId: string;
  /** Lease length from the claim (database clock). */
  readonly leaseMs: number;
}

export interface ClaimedJob {
  readonly id: string;
  readonly type: JobType;
  readonly payload: unknown;
  /** Attempts including this one. */
  readonly attempts: number;
  readonly maxAttempts: number;
  /** The generation every result of this claim must be recorded under. */
  readonly leaseGeneration: bigint;
  readonly leaseExpiresAt: Date;
}

interface ClaimedRow {
  id: string;
  type: JobType;
  payload: unknown;
  attempts: number;
  max_attempts: number;
  lease_generation: bigint;
  lease_expires_at: Date;
}

/**
 * Claims up to `limit` due jobs, oldest `run_after` first: PENDING or
 * FAILED_RETRYABLE with `run_after <= now()`, and RUNNING jobs whose lease has
 * expired (a crashed or stalled worker, B1.3) and that still have attempts
 * left (buryExhaustedLeases handles the others). Each claimed job becomes RUNNING
 * with `lease_owner = workerId`, `lease_expires_at = now() + leaseMs`, its
 * `lease_generation` and `attempts` incremented. Rows another transaction has
 * locked are skipped, not waited for. `transactionOptions` carries the test
 * barrier hooks.
 */
export async function claimJobs(
  db: PrismaClient,
  options: ClaimOptions,
  transactionOptions: TransactionOptions = {},
): Promise<ClaimedJob[]> {
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new RangeError('limit must be a positive integer');
  }
  const rows = await runInTransaction(
    db,
    async (tx) =>
      // The first branch repeats the Q-14 partial index predicate
      // (jobs_run_after_due_idx). The expired-lease branch is not served by
      // that index; at this scale a scan is acceptable, and another index
      // would be a schema object outside the ERD (B1.3 notes, gate 2).
      tx.db.$queryRaw<ClaimedRow[]>`
        WITH due AS (
          SELECT id FROM jobs
          WHERE (status IN ('PENDING', 'FAILED_RETRYABLE') AND run_after <= now())
             OR (status = 'RUNNING' AND lease_expires_at <= now() AND attempts < max_attempts)
          ORDER BY run_after, id
          LIMIT ${options.limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE jobs AS j
        SET status = 'RUNNING',
            lease_owner = ${options.workerId},
            lease_expires_at = now() + make_interval(secs => ${options.leaseMs}::double precision / 1000),
            lease_generation = j.lease_generation + 1,
            attempts = j.attempts + 1
        FROM due
        WHERE j.id = due.id
        RETURNING j.id::text AS id, j.type, j.payload, j.attempts, j.max_attempts,
                  j.lease_generation, j.lease_expires_at`,
    transactionOptions,
  );
  return rows
    .map((row) => ({
      id: row.id,
      type: row.type,
      payload: row.payload,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      leaseGeneration: row.lease_generation,
      leaseExpiresAt: row.lease_expires_at,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface BuriedJob {
  readonly id: string;
  readonly type: JobType;
}

/** `last_error` of a job whose last lease expired with no attempts left. */
export const LEASE_EXPIRED_ERROR = 'LeaseExpired';

/**
 * Marks DEAD every RUNNING job whose lease has expired after its last allowed
 * attempt, so a job that kills its worker every time cannot run forever. The
 * generation is incremented, so the stalled worker that held the lease cannot
 * record a result over DEAD afterwards. Rows locked elsewhere are skipped.
 * Returns the jobs, for the caller to log (System Design §4.7: exhausted
 * attempts are surfaced, never dropped silently).
 */
export async function buryExhaustedLeases(db: PrismaClient): Promise<BuriedJob[]> {
  return runInTransaction(
    db,
    async (tx) =>
      tx.db.$queryRaw<BuriedJob[]>`
      WITH exhausted AS (
        SELECT id FROM jobs
        WHERE status = 'RUNNING' AND lease_expires_at <= now() AND attempts >= max_attempts
        FOR UPDATE SKIP LOCKED
      )
      UPDATE jobs AS j
      SET status = 'DEAD',
          lease_expires_at = NULL,
          lease_generation = j.lease_generation + 1,
          last_error = ${LEASE_EXPIRED_ERROR}
      FROM exhausted
      WHERE j.id = exhausted.id
      RETURNING j.id::text AS id, j.type`,
  );
}
