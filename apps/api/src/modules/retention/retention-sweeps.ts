import { runInTransaction } from '../../common/database/transaction';
import type { ConfiguredValues } from '../../common/config/configured-values';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';

// The retention deletes of ERD §5.5. Each kind deletes in batches, one transaction per batch, so
// a large backlog never holds many row locks at once. A batch that comes back short ends the
// kind; a stop signal ends it between two batches and the next round goes on.

const DAY_SECONDS = 24 * 60 * 60;
/** ERD §5.5: sessions and auth tokens are kept 30 days after they stop being valid. */
const SESSION_AND_TOKEN_RETENTION_SECONDS = 30 * DAY_SECONDS;
/** ERD §5.5: succeeded jobs are kept seven days; dead jobs until handled. */
const SUCCEEDED_JOB_RETENTION_SECONDS = 7 * DAY_SECONDS;
/**
 * Added to the 24-hour horizon before a receipt may go: the API checks an ID's age before its
 * transaction, so a command that passed the check can still be waiting for its locks.
 */
const REPLAY_MARGIN_SECONDS = 60 * 60;

export interface RetentionCounts {
  readonly receipts: number;
  readonly sessions: number;
  readonly authTokens: number;
  readonly jobs: number;
}

export interface SweepOptions {
  readonly batchSize: number;
  /** Aborted at shutdown: no batch starts after it. */
  readonly signal: AbortSignal;
}

function ago(seconds: number): Prisma.Sql {
  return Prisma.sql`now() - ${seconds}::integer * interval '1 second'`;
}

async function deleteInBatches(
  prisma: PrismaClient,
  label: string,
  { batchSize, signal }: SweepOptions,
  ids: (limit: number) => Prisma.Sql,
  table: string,
): Promise<number> {
  let deleted = 0;
  while (!signal.aborted) {
    const count = await runInTransaction(
      prisma,
      ({ tx }) => tx.$executeRaw`DELETE FROM ${Prisma.raw(table)} WHERE id IN (${ids(batchSize)})`,
      { label },
    );
    deleted += count;
    if (count < batchSize) break;
  }
  return deleted;
}

/** Runs the four retention deletes in turn and returns how many rows each removed. */
export async function sweepRetention(
  prisma: PrismaClient,
  values: ConfiguredValues,
  options: SweepOptions,
): Promise<RetentionCounts> {
  const { receiptRetentionSeconds, maxAgeSeconds } = values.operationIds;
  // A receipt, tombstone included, outlives the horizon of its own ID: a tombstone can fence an
  // ID dated in the future (System Design §4.8.4), and once the receipt is gone the ID must
  // already be refused as older than the horizon (ERD §2.7). An ID with no readable time gives
  // NULL, and its receipt is kept.
  const receipts = await deleteInBatches(
    prisma,
    'retention.receipts',
    options,
    (limit) => Prisma.sql`
      SELECT id FROM operation_receipts
       WHERE created_at < ${ago(receiptRetentionSeconds)}
         AND uuid_extract_timestamp(id) < ${ago(maxAgeSeconds + REPLAY_MARGIN_SECONDS)}
       LIMIT ${limit}::integer`,
    'operation_receipts',
  );
  // A session stops being valid at the first of revocation, absolute expiry and idle expiry.
  const sessions = await deleteInBatches(
    prisma,
    'retention.sessions',
    options,
    (limit) => Prisma.sql`
      SELECT id FROM sessions
       WHERE least(revoked_at, expires_at,
                   last_seen_at + ${values.sessions.idleExpirySeconds}::integer * interval '1 second')
             < ${ago(SESSION_AND_TOKEN_RETENTION_SECONDS)}
       LIMIT ${limit}::integer`,
    'sessions',
  );
  const authTokens = await deleteInBatches(
    prisma,
    'retention.auth_tokens',
    options,
    (limit) => Prisma.sql`
      SELECT id FROM auth_tokens
       WHERE least(consumed_at, expires_at) < ${ago(SESSION_AND_TOKEN_RETENTION_SECONDS)}
       LIMIT ${limit}::integer`,
    'auth_tokens',
  );
  const jobs = await deleteInBatches(
    prisma,
    'retention.jobs',
    options,
    (limit) => Prisma.sql`
      SELECT id FROM jobs
       WHERE status = 'SUCCEEDED' AND completed_at < ${ago(SUCCEEDED_JOB_RETENTION_SECONDS)}
       LIMIT ${limit}::integer`,
    'jobs',
  );
  return { receipts, sessions, authTokens, jobs };
}
