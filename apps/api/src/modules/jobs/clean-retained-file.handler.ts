import { runInTransaction } from '../../common/database/transaction';
import { StorageUnavailable, type StorageService } from '../../common/storage/storage.service';
import type { PrismaClient } from '../../generated/prisma/client';
import type { JobHandler } from './job-runner';

// The CLEAN_RETAINED_FILE job (FR-22, System Design §5.4.3). A removed file is kept while a matter
// could still need it: its removal change must be FINAL or RESOLVED, or be a RESOLUTION_APPLIED
// change, which has no window (FR-30), and the card must have no open case. The job rechecks both
// under the card's row FOR SHARE, which an objection registration holds FOR UPDATE, so a case
// opened while the job waits is seen. The decision (state PURGED, so history stops offering the
// file) commits before the object is deleted; purgedAt is recorded after the delete. A run that
// finds PURGED without purgedAt was interrupted after the decision, and finishes it.

/** The handler's last_error codes. `retry` runs the job again after the backoff. */
export const CLEAN_RETAINED_CODE = Object.freeze({
  /** dead: the payload is not exactly { attachmentId: <UUID>, cardId: <UUID> }. */
  PAYLOAD_INVALID: 'RETAINED_FILE_PAYLOAD_INVALID',
  /** retry: the delete failed; the file is already PURGED and the next run deletes again. */
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface FileIds {
  readonly attachmentId: string;
  readonly cardId: string;
}

function parsePayload(payload: unknown): FileIds | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { attachmentId, cardId, ...rest } = payload as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  if (typeof attachmentId !== 'string' || !UUID.test(attachmentId)) return undefined;
  if (typeof cardId !== 'string' || !UUID.test(cardId)) return undefined;
  return { attachmentId, cardId };
}

interface FileRow {
  readonly state: string;
  readonly key: string;
  readonly purged: boolean;
  readonly settled: boolean;
}

/**
 * Purges one retained file when its removal is settled and its card has no open case: the file
 * becomes PURGED, its object is deleted (a missing object counts as deleted) and purgedAt is set.
 * A file that is not eligible, is ACTIVE again, or is gone with its card is a success with no
 * effect: the finalizer or a later case closure enqueues the job again under its own key.
 */
export function createCleanRetainedFileHandler(deps: {
  readonly prisma: PrismaClient;
  readonly storage: Pick<StorageService, 'delete'>;
}): JobHandler {
  return async ({ payload }) => {
    const ids = parsePayload(payload);
    if (ids === undefined) return { outcome: 'dead', code: CLEAN_RETAINED_CODE.PAYLOAD_INVALID };
    const key = await runInTransaction(
      deps.prisma,
      async ({ tx, lockRows }) => {
        await lockRows('card', 'cards', [ids.cardId], 'SHARE');
        await lockRows('entity', 'attachments', [ids.attachmentId], 'UPDATE');
        const [file] = await tx.$queryRaw<FileRow[]>`
          SELECT a.state::text AS state, a.object_key AS key, a.purged_at IS NOT NULL AS purged,
                 COALESCE(ch.finality IN ('FINAL', 'RESOLVED')
                            OR (ch.change_type = 'RESOLUTION_APPLIED'
                                AND ch.finality = 'NOT_APPLICABLE'), false)
                   AND NOT EXISTS (SELECT 1 FROM dispute_cases d
                                    WHERE d.card_id = a.card_id AND d.status = 'OPEN') AS settled
            FROM attachments a LEFT JOIN card_changes ch ON ch.id = a.removed_change_id
           WHERE a.id = ${ids.attachmentId}::uuid AND a.card_id = ${ids.cardId}::uuid`;
        if (file === undefined) return undefined;
        if (file.state === 'PURGED') return file.purged ? undefined : file.key;
        if (file.state !== 'REMOVED' || !file.settled) return undefined;
        await tx.$executeRaw`
          UPDATE attachments SET state = 'PURGED' WHERE id = ${ids.attachmentId}::uuid`;
        return file.key;
      },
      { label: 'job.CLEAN_RETAINED_FILE' },
    );
    if (key === undefined) return { outcome: 'succeeded' };
    try {
      await deps.storage.delete(key);
    } catch (error: unknown) {
      // The adapter has logged the failure (storage.failed); anything else is the runner's.
      if (error instanceof StorageUnavailable) {
        return { outcome: 'retry', code: CLEAN_RETAINED_CODE.STORAGE_UNAVAILABLE };
      }
      throw error;
    }
    // One statement on a row that is PURGED already: no other path writes it, so it needs no
    // lock chain, and a second run that got here too leaves the first run's time.
    await deps.prisma.$executeRaw`
      UPDATE attachments SET purged_at = clock_timestamp()
       WHERE id = ${ids.attachmentId}::uuid AND state = 'PURGED' AND purged_at IS NULL`;
    return { outcome: 'succeeded' };
  };
}
