import { replaceEqualDeep } from '@tanstack/react-query';
import type { BoardSummary } from '@workaholyx/contracts';

/** What an entry of the cache may hold: a board's snapshot, or a refusal, a list, nothing yet. */
type Entry = Partial<Pick<BoardSummary, 'board'>> | null | undefined;

/**
 * What the cache keeps when a read is answered: `shown` while the answer is an older snapshot of
 * the same board (System Design §4.6), otherwise the answer, as the library itself would keep it.
 * An equal revision is taken: a hold, a status name and the review policy do not raise it.
 */
export function newerSnapshot(shown: unknown, answer: unknown): unknown {
  const before = (shown as Entry)?.board;
  const after = (answer as Entry)?.board;
  if (before && after?.id === before.id && after.boardRevision < before.boardRevision) return shown;
  return replaceEqualDeep(shown, answer);
}
