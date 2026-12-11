import { Injectable } from '@nestjs/common';
import type { InvalidateSignal } from '@workaholyx/contracts';
import { ApiLogger, exceptionDetails } from '../../common/logging/logger.module';
import type { Prisma } from '../../generated/prisma/client';
import { RealtimeGateway, roomOf } from './realtime.gateway';
import { ownRoom } from './socket-handshake';

/**
 * Sends `invalidate` signals (ADR-0006, System Design §4.7). A signal holds a scope, an ID and a
 * board revision only. A command registers its signals with `afterCommit`, in the branch that
 * applied it, so a duplicate, a refusal and a rollback send nothing:
 *
 *   const signals = await boardSignals(tx, boardId, cardId);
 *   afterCommit(() => publisher.publish(signals));
 */
@Injectable()
export class RealtimePublisher {
  constructor(
    private readonly gateway: RealtimeGateway,
    private readonly logger: ApiLogger,
  ) {}

  /**
   * Best effort: a failure is logged once and never reaches the caller, because the change is
   * committed and a lost signal is repaired by the revision probe.
   */
  publish(signals: readonly InvalidateSignal[]): void {
    try {
      const { server } = this.gateway;
      for (const signal of signals) {
        const room =
          signal.scope === 'notifications' ? ownRoom(signal.id) : roomOf(signal.scope, signal.id);
        server.to(room).emit('invalidate', signal);
      }
    } catch (error) {
      this.logger.write(
        'error',
        {
          event: 'realtime.publish_failed',
          scopes: [...new Set(signals.map(({ scope }) => scope))],
          error: exceptionDetails(error),
        },
        'Realtime publish failed',
      );
    }
  }
}

/**
 * The signals of a change to a board: the board, with its revision after the change, and the card
 * when one changed. Call it after the command's last write, still inside its transaction: the
 * board row is locked, so the revision read is the one that commits.
 */
export async function boardSignals(
  tx: Prisma.TransactionClient,
  boardId: string,
  cardId?: string,
): Promise<InvalidateSignal[]> {
  const [row] = await tx.$queryRaw<{ boardRevision: number }[]>`
    SELECT board_revision::integer AS "boardRevision" FROM boards WHERE id = ${boardId}::uuid`;
  if (row === undefined) throw new Error('The changed board was not read back.');
  const signals: InvalidateSignal[] = [
    { scope: 'board', id: boardId, boardRevision: row.boardRevision },
  ];
  if (cardId !== undefined) signals.push(cardSignal(cardId));
  return signals;
}

export const cardSignal = (cardId: string): InvalidateSignal => ({
  scope: 'card',
  id: cardId,
  boardRevision: null,
});

/** The badge signal of each person who was just given a notification or read one. */
export const notificationSignals = (userIds: readonly string[]): InvalidateSignal[] =>
  userIds.map((id) => ({ scope: 'notifications', id, boardRevision: null }));
