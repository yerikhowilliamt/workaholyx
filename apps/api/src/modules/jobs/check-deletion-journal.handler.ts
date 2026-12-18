import type { ApiLogger } from '../../common/logging/logger.module';
import { StorageUnavailable, type StorageService } from '../../common/storage/storage.service';
import type { PrismaClient } from '../../generated/prisma/client';
import { deletionIntentKey, type JournalRetention } from './deletion-journal';
import type { JobHandler } from './job-runner';

// The CHECK_DELETION_JOURNAL job (System Design §5.4.2 "Completeness guarantee"): once a day, every
// card purged within the journal's retention must still have its intent entry, because a restore
// re-purges only the cards the journal names. A missing entry is logged for the operator, card ID
// only, and the job succeeds: nothing here can write the entry again. The worker may read an
// entry's head but not list the bucket (System Design §5.4.1), so it checks one key per record.

/** The handler's last_error codes. `retry` runs the job again after the backoff. */
export const CHECK_JOURNAL_CODE = Object.freeze({
  /** retry: a head failed other than as missing; the adapter logged `storage.failed`. */
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
});

/**
 * Checks the intent entry of every deletion record whose purge completed within the journal's
 * retention (`deletionJournal.retentionSeconds`, System Design §6.2): an older entry may have
 * left the bucket on purpose. One `deletion_journal.missing` line per card without its entry.
 * The records are read at once: they are as many as the cards purged in that time.
 */
export function createCheckDeletionJournalHandler(deps: {
  readonly prisma: PrismaClient;
  readonly operations: Pick<StorageService, 'exists'>;
  readonly journal: JournalRetention;
  readonly logger: ApiLogger;
}): JobHandler {
  return async () => {
    const records = await deps.prisma.$queryRaw<{ cardId: string }[]>`
      SELECT card_id AS "cardId" FROM card_deletion_records
       WHERE deleted_at > clock_timestamp() - make_interval(secs => ${deps.journal.retentionSeconds})
       ORDER BY card_id`;
    const missing: string[] = [];
    try {
      for (const { cardId } of records) {
        if (!(await deps.operations.exists(deletionIntentKey(cardId)))) missing.push(cardId);
      }
    } catch (error: unknown) {
      // Logged only after every head answered, so a retry never repeats a line.
      if (error instanceof StorageUnavailable) {
        return { outcome: 'retry', code: CHECK_JOURNAL_CODE.STORAGE_UNAVAILABLE };
      }
      throw error;
    }
    for (const cardId of missing) {
      deps.logger.write(
        'error',
        { event: 'deletion_journal.missing', cardId },
        'Deletion journal intent entry missing',
      );
    }
    return { outcome: 'succeeded' };
  };
}
