import { Injectable } from '@nestjs/common';
import type { InvalidateSignal } from '@workaholyx/contracts';
import { ApiLogger, exceptionDetails } from '../../common/logging/logger.module';
import { Prisma } from '../../generated/prisma/client';
import { workspaceReadableBy } from '../organizations/access';
import { RealtimeGateway, roomOf } from './realtime.gateway';
import { RedisLink } from './redis-adapter';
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
    private readonly redis: RedisLink,
  ) {}

  /**
   * Best effort: a failure is logged once and never reaches the caller, because the change is
   * committed. A lost signal is repaired by the revision probe only when the change advanced the
   * board revision; any other is repaired when the client reconnects or regains focus and reads
   * the board again (System Design §4.6). The sockets of this process
   * are served first; a send to the other processes that Redis does not take, whether the link is
   * down or Redis refuses it, is logged when its rejection arrives.
   */
  publish(signals: readonly InvalidateSignal[]): void {
    try {
      const { server } = this.gateway;
      const sent = this.redis.failureOf(() => {
        for (const signal of signals) {
          const room =
            signal.scope === 'notifications' ? ownRoom(signal.id) : roomOf(signal.scope, signal.id);
          server.to(room).emit('invalidate', signal);
        }
      });
      void sent.then((error) => {
        if (error !== undefined) this.logFailure(signals, error);
      });
    } catch (error) {
      this.logFailure(signals, error);
    }
  }

  private logFailure(signals: readonly InvalidateSignal[], error: unknown): void {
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

/** A signal for a scope that carries no board revision: an organization or a workspace. */
export const scopeSignal = (scope: 'organization' | 'workspace', id: string): InvalidateSignal => ({
  scope,
  id,
  boardRevision: null,
});

/** The badge signal of each person who read a notification. */
export const notificationSignals = (userIds: readonly string[]): InvalidateSignal[] =>
  userIds.map((id) => ({ scope: 'notifications', id, boardRevision: null }));

/**
 * The badge signals of the people a command just notified, for those who may still read the
 * card's workspace (FR-10, the rule of the inbox): a person who was removed or deactivated keeps
 * their notification row, hidden, but is not told live (System Design §8.2). Call it after the
 * command's last write, inside the transaction, so the rule is read under the command's locks.
 */
export async function notifiedSignals(
  tx: Prisma.TransactionClient,
  workspace: { readonly id: string; readonly organizationId: string },
  userIds: readonly string[],
): Promise<InvalidateSignal[]> {
  const readers: string[] = [];
  for (const userId of userIds) {
    const [row] = await tx.$queryRaw<{ readable: boolean }[]>`
      SELECT ${workspaceReadableBy(
        Prisma.sql`${workspace.id}::uuid`,
        Prisma.sql`${workspace.organizationId}::uuid`,
        userId,
      )} AS readable`;
    if (row?.readable === true) readers.push(userId);
  }
  return notificationSignals(readers);
}
