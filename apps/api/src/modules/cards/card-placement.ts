// The shared order of a column (FR-39, System Design §6.2): each (board, status) column holds the
// positions 0..n-1. A card that changes status goes to the end of its new column and its old column
// closes the gap, in the transaction of the change. Every caller holds the board row FOR UPDATE, so
// two placements on one board never interleave; the unique (board, status, position) is checked at
// COMMIT, so the rows may collide in between.
import { Prisma } from '../../generated/prisma/client';
import type { CardStatus } from '@workaholyx/contracts';

/** The position after the last card of the column, as an SQL expression; 0 for an empty column. */
export function endOfColumn(boardId: string, status: CardStatus): Prisma.Sql {
  return Prisma.sql`(SELECT COALESCE(MAX(column_position) + 1, 0) FROM cards
                      WHERE board_id = ${boardId}::uuid AND status = ${status}::card_status)`;
}

/** Moves every card after `position` in the column up by one, after a card left it. */
export async function closeGap(
  tx: Prisma.TransactionClient,
  boardId: string,
  status: CardStatus,
  position: number,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE cards SET column_position = column_position - 1
     WHERE board_id = ${boardId}::uuid AND status = ${status}::card_status
       AND column_position > ${position}`;
}

/**
 * The column's order after moving `cardId` between its new neighbors (System Design §4.6, D-17),
 * or null when they do not fit the column: a neighbor not in it (the moved card excluded), a
 * `nextCardId` that is not after `previousCardId`, or no neighbor in a column with other cards.
 * The card goes directly after `previousCardId`, or directly before `nextCardId` alone, so cards a
 * filter hid between the two stay together after it and keep their relative order.
 */
export function resolveMove(
  column: readonly string[],
  cardId: string,
  previousCardId: string | null,
  nextCardId: string | null,
): string[] | null {
  const others = column.filter((id) => id !== cardId);
  const previous = previousCardId === null ? -1 : others.indexOf(previousCardId);
  const next = nextCardId === null ? others.length : others.indexOf(nextCardId);
  if (previous === -1 && previousCardId !== null) return null;
  if (next === -1 || next <= previous) return null;
  if (previousCardId === null && nextCardId === null && others.length > 0) return null;
  const at = previousCardId === null ? next : previous + 1;
  return [...others.slice(0, at), cardId, ...others.slice(at)];
}
