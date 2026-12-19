import type { ConfiguredValues } from '../../common/config/configured-values';
import type { StorageService } from '../../common/storage/storage.service';

// The deletion journal (System Design §5.4.1, §5.4.2 steps 2 and 6): two small entries per card in
// the operations bucket, written with `OperationsStorage`. The intent comes before any object or
// row of the card is destroyed; the completion after the card's rows are gone. Each is locked with
// the `deletionJournal` values of System Design §6.2 (governance mode, 30 days) from the moment
// it is written, so the proof that a card was deleted outlives an accidental or hostile delete.
//
//   await putDeletionIntent(operations, config.values.deletionJournal, { cardId, workspaceId, ... });
//
// An entry holds IDs and times only: never a title, a file name or any text of the card (§7.4).
// A failed put is a StorageUnavailable that the caller answers with `retry`; a retry puts the
// entry again, which in a versioned bucket only adds a version. The body differs only in the job
// that wrote it.

/** The intent entry: what was decided and for whom, so a restore can rebuild the deletion record. */
export interface DeletionIntent {
  readonly cardId: string;
  readonly workspaceId: string;
  readonly requestedByUserId: string;
  readonly authorizedAt: Date;
  readonly jobId: string;
}

/** The completion entry. */
export interface DeletionCompletion {
  readonly cardId: string;
  readonly completedAt: Date;
}

/** The lock a journal entry is written with: the `deletionJournal` values of System Design §6.2. */
export type JournalRetention = ConfiguredValues['deletionJournal'];

/** The only operations the journal needs from the storage adapter. */
type JournalStorage = Pick<StorageService, 'put'>;

const SECOND_MS = 1000;

export const deletionIntentKey = (cardId: string): string => `deletion-journal/${cardId}/intent`;
export const deletionCompletionKey = (cardId: string): string =>
  `deletion-journal/${cardId}/complete`;

async function putEntry(
  storage: JournalStorage,
  retention: JournalRetention,
  key: string,
  body: Readonly<Record<string, string>>,
): Promise<void> {
  const retainUntil = new Date(Date.now() + retention.retentionSeconds * SECOND_MS);
  await storage.put(key, Buffer.from(JSON.stringify(body), 'utf8'), 'application/json', {
    lock: { mode: retention.objectLockMode, retainUntil },
  });
}

/** Writes `deletion-journal/{cardId}/intent`; resolves once the provider confirmed the put. */
export function putDeletionIntent(
  storage: JournalStorage,
  retention: JournalRetention,
  intent: DeletionIntent,
): Promise<void> {
  return putEntry(storage, retention, deletionIntentKey(intent.cardId), {
    cardId: intent.cardId,
    workspaceId: intent.workspaceId,
    requestedByUserId: intent.requestedByUserId,
    authorizedAt: intent.authorizedAt.toISOString(),
    jobId: intent.jobId,
  });
}

/** Writes `deletion-journal/{cardId}/complete`; resolves once the provider confirmed the put. */
export function putDeletionCompletion(
  storage: JournalStorage,
  retention: JournalRetention,
  completion: DeletionCompletion,
): Promise<void> {
  return putEntry(storage, retention, deletionCompletionKey(completion.cardId), {
    cardId: completion.cardId,
    completedAt: completion.completedAt.toISOString(),
  });
}
