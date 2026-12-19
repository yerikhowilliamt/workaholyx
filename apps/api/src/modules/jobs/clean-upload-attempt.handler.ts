import { runInTransaction } from '../../common/database/transaction';
import { StorageUnavailable, type StorageService } from '../../common/storage/storage.service';
import type { PrismaClient } from '../../generated/prisma/client';
import type { JobHandler } from './job-runner';

// The CLEAN_UPLOAD_ATTEMPT job (FR-22, System Design §5.2: abandoned attempts expire): an attempt
// that was never finalized becomes EXPIRED and its temporary object is deleted. The decision is
// taken under the attempt's row lock and committed before the object is deleted, so a storage
// failure leaves an EXPIRED row whose object the next run deletes, never a usable attempt without
// its object. A finalization takes the same row lock with its UPDATE to FINALIZED, so of the two
// only the first to commit changes the row. A finalization cannot read an attempt as live and
// still be open when the drain margin ends: Prisma ends an interactive transaction after 5 s.

/**
 * How long after `expiresAt` an attempt's temporary object may still be written: the bytes travel
 * through the API, a request may last Node's 300 s timeout, then the put's 10 s limit, plus slack.
 * Not a System Design 6.2 value. A request that passed the upload route's checks just before a
 * purge authorization writes its object, and only then its attempt row, up to this long after
 * that authorization; so the purge waits this margin after every attempt's `expiresAt` and after
 * the authorization itself before it deletes a card's uploads.
 */
export const UPLOAD_DRAIN_MARGIN_SECONDS = 360;

/** The handler's last_error codes. `retry` runs the job again after the backoff. */
export const CLEAN_UPLOAD_CODE = Object.freeze({
  /** dead: the payload is not exactly { uploadAttemptId: <UUID>, cardId: <UUID> }. */
  PAYLOAD_INVALID: 'UPLOAD_PAYLOAD_INVALID',
  /** retry: the attempt is still ISSUED or STORED and inside its drain margin. */
  NOT_DRAINED: 'ATTEMPT_NOT_DRAINED',
  /** retry: the delete failed; the row is already EXPIRED and the next run deletes again. */
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePayload(payload: unknown): { readonly uploadAttemptId: string } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { uploadAttemptId, cardId, ...rest } = payload as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  if (typeof uploadAttemptId !== 'string' || !UUID.test(uploadAttemptId)) return undefined;
  if (typeof cardId !== 'string' || !UUID.test(cardId)) return undefined;
  return { uploadAttemptId };
}

interface AttemptRow {
  readonly status: string;
  readonly key: string;
  readonly drained: boolean;
}

/**
 * Expires one attempt and deletes its temporary object. An ISSUED or STORED attempt past its
 * drain margin becomes EXPIRED; a FINALIZED, REJECTED or EXPIRED one keeps its row and only loses
 * its temporary object (a finalization's own delete is best effort); an attempt that is gone, with
 * its card, is a success. Deleting a key that holds no object succeeds.
 */
export function createCleanUploadAttemptHandler(deps: {
  readonly prisma: PrismaClient;
  readonly storage: Pick<StorageService, 'delete'>;
}): JobHandler {
  return async ({ payload }) => {
    const ids = parsePayload(payload);
    if (ids === undefined) return { outcome: 'dead', code: CLEAN_UPLOAD_CODE.PAYLOAD_INVALID };
    const decided = await runInTransaction(
      deps.prisma,
      async ({ tx, lockRows }) => {
        await lockRows('entity', 'upload_attempts', [ids.uploadAttemptId], 'UPDATE');
        const [row] = await tx.$queryRaw<AttemptRow[]>`
          SELECT status::text AS status, temp_object_key AS key,
                 expires_at + make_interval(secs => ${UPLOAD_DRAIN_MARGIN_SECONDS})
                   < clock_timestamp() AS drained
            FROM upload_attempts WHERE id = ${ids.uploadAttemptId}::uuid`;
        if (row === undefined) return 'gone' as const;
        if (row.status === 'ISSUED' || row.status === 'STORED') {
          if (!row.drained) return 'not drained' as const;
          await tx.$executeRaw`
            UPDATE upload_attempts SET status = 'EXPIRED' WHERE id = ${ids.uploadAttemptId}::uuid`;
        }
        return row.key;
      },
      { label: 'job.CLEAN_UPLOAD_ATTEMPT' },
    );
    if (decided === 'gone') return { outcome: 'succeeded' };
    if (decided === 'not drained') return { outcome: 'retry', code: CLEAN_UPLOAD_CODE.NOT_DRAINED };
    try {
      await deps.storage.delete(decided);
    } catch (error: unknown) {
      // The adapter has logged the failure (storage.failed); anything else is the runner's.
      if (error instanceof StorageUnavailable) {
        return { outcome: 'retry', code: CLEAN_UPLOAD_CODE.STORAGE_UNAVAILABLE };
      }
      throw error;
    }
    return { outcome: 'succeeded' };
  };
}
