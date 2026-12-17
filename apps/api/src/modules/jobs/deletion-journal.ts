import type { StorageService } from '../../common/storage/storage.service';

// The deletion journal (System Design §5.4.1, §5.4.2 steps 2 and 6): two small entries per card in
// the operations bucket, written with `OperationsStorage`. The intent comes before any object or
// row of the card is destroyed; the completion after the card's rows are gone. Each is locked in
// governance mode for `deletionJournal.retentionSeconds` (System Design §6.2) from the moment it
// is written, so the proof that a card was deleted outlives an accidental or hostile delete.
//
//   await putDeletionIntent(operations, retentionSeconds, { cardId, workspaceId, ... });
//
// An entry holds IDs and times only: never a title, a file name or any text of the card (§7.4).
// A failed put is a StorageUnavailable that the caller answers with `retry`; a retry puts the
// same body again, which in a versioned bucket only adds a version with identical content.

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

/** The only operations the journal needs from the storage adapter. */
type JournalStorage = Pick<StorageService, 'put'>;

const SECOND_MS = 1000;

export const deletionIntentKey = (cardId: string): string => `deletion-journal/${cardId}/intent`;
export const deletionCompletionKey = (cardId: string): string =>
  `deletion-journal/${cardId}/complete`;

async function putEntry(
  storage: JournalStorage,
  retentionSeconds: number,
  key: string,
  body: Readonly<Record<string, string>>,
): Promise<void> {
  const retainUntil = new Date(Date.now() + retentionSeconds * SECOND_MS);
  await storage.put(key, Buffer.from(JSON.stringify(body), 'utf8'), 'application/json', {
    retainUntil,
  });
}

/** Writes `deletion-journal/{cardId}/intent`; resolves once the provider confirmed the put. */
export function putDeletionIntent(
  storage: JournalStorage,
  retentionSeconds: number,
  intent: DeletionIntent,
): Promise<void> {
  return putEntry(storage, retentionSeconds, deletionIntentKey(intent.cardId), {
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
  retentionSeconds: number,
  completion: DeletionCompletion,
): Promise<void> {
  return putEntry(storage, retentionSeconds, deletionCompletionKey(completion.cardId), {
    cardId: completion.cardId,
    completedAt: completion.completedAt.toISOString(),
  });
}
