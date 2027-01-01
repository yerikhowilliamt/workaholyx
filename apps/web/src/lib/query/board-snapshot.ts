import { replaceEqualDeep } from '@tanstack/react-query';
import type { BoardSummary, CardDetail } from '@workaholyx/contracts';

/** What an entry of the cache may hold: a board's snapshot, a card, or a refusal, a list, nothing. */
type Entry =
  | (Partial<Pick<BoardSummary, 'board'>> & Partial<Pick<CardDetail, 'id' | 'version'>>)
  | null
  | undefined;

/**
 * What the cache keeps when a read is answered: `shown` while the answer is an older snapshot of
 * the same board (System Design §4.6) or an older version of the same card, otherwise the answer,
 * as the library itself would keep it. An equal revision or version is taken: a hold, a status
 * name, the review policy and a move do not raise it.
 */
export function newerSnapshot(shown: unknown, answer: unknown): unknown {
  const before = shown as Entry;
  const after = answer as Entry;
  const board = before?.board;
  const next = after?.board;
  if (board && next?.id === board.id && next.boardRevision < board.boardRevision) return shown;
  const version = before?.version;
  if (version !== undefined && after?.id === before?.id && (after?.version ?? version) < version) {
    return shown;
  }
  return replaceEqualDeep(shown, answer);
}
