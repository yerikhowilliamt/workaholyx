import { Injectable } from '@nestjs/common';
import {
  type CardMoveRequest,
  type CardMoveResult,
  cardMoveResultSchema,
} from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import { requireWorkspaceMember, requireWorkspaceOwner } from '../organizations/access';
import { CardCommandsService, refusalOf } from './card-commands.service';
import { resolveMove } from './card-placement';
import { findCardScope } from './card-policy';
import { requireAdmitted } from '../disputes/case-intake';
import { boardSignals } from '../realtime/realtime-publisher';

// The shared reorder of FR-39 (System Design §4.6, §6.2, D-17), in the command order of
// card-commands.service.ts with the lock chain of System Design §4.8.3 "Reorder": organization and
// workspace FOR SHARE, board FOR UPDATE, then every card of the moved card's column FOR UPDATE.
// Under the board lock no card of the board changes status or is created, so the column read
// there is the column that gets locked. A move is not disputable: an order read at another board
// revision is refused, never merged. It writes no card change and no card version. The assignment
// hold does not stop it, since FR-12 holds status changes and a move never changes a status. An
// open case refuses it (FR-39), and so do a pending deletion and a purge authorization (the
// admission check).

@Injectable()
export class CardReorderService {
  constructor(private readonly commands: CardCommandsService) {}

  /**
   * Moves the card between `previousCardId` and `nextCardId` of its column, for an effective
   * Workspace Owner. Applied: the column's positions rewritten densely and `boardRevision`
   * advanced by one, answered with the new revision. Another `boardRevision`, or neighbors that do
   * not fit the column (`resolveMove`), answer ORDER_STALE.
   */
  move(userId: string, cardId: string, input: CardMoveRequest): Promise<CardMoveResult> {
    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: 'card.move',
      payloadHash: payloadHash('card.move', { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    const target = { operationId: input.operationId, cardId };
    return this.commands.runWith(
      'card.move',
      userId,
      target,
      async (context) => {
        const { tx, lockRows } = context;
        const scope = await findCardScope(tx, cardId);
        await lockRows('organization', 'organizations', [scope.workspace.organizationId], 'SHARE');
        await lockRows('workspace', 'workspaces', [scope.workspace.id], 'SHARE');
        await lockRows('board', 'boards', [scope.boardId], 'UPDATE');
        const column = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM cards
           WHERE board_id = ${scope.boardId}::uuid
             AND status = (SELECT status FROM cards WHERE id = ${cardId}::uuid)
           ORDER BY column_position`;
        if (column.length === 0) throw new ApiException('NOT_FOUND');
        await lockRows(
          'card',
          'cards',
          column.map((row) => row.id),
          'UPDATE',
        );
        const [state] = await tx.$queryRaw<
          { workspaceStatus: string; boardStatus: string; boardRevision: number }[]
        >`
          SELECT w.status::text AS "workspaceStatus", b.status::text AS "boardStatus",
                 b.board_revision::integer AS "boardRevision"
            FROM boards b JOIN workspaces w ON w.id = b.workspace_id
           WHERE b.id = ${scope.boardId}::uuid`;
        if (state === undefined) throw new Error('The locked board was not read back.');
        await requireWorkspaceMember(tx, scope.workspace, userId);

        return executeOnce(tx, intent, async () => {
          const refusal = await refusalOf(async () => {
            await requireWorkspaceOwner(tx, scope.workspace, userId);
            if (state.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
            if (state.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
            await requireAdmitted(tx, cardId);
          });
          if (refusal !== null) return refusal;
          const order =
            state.boardRevision === input.boardRevision
              ? resolveMove(
                  column.map((row) => row.id),
                  cardId,
                  input.previousCardId,
                  input.nextCardId,
                )
              : null;
          if (order === null) return { status: 'REJECTED', code: 'ORDER_STALE' };

          // The unique (board, status, position) is checked at COMMIT, so rows may pass each other.
          await tx.$executeRaw`
            UPDATE cards c SET column_position = v.position - 1
              FROM unnest(${order}::uuid[]) WITH ORDINALITY AS v(id, position)
             WHERE c.id = v.id AND c.column_position <> v.position - 1`;
          await tx.$executeRaw`
            UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${scope.boardId}::uuid`;
          const boardRevision = state.boardRevision + 1;
          this.commands.signalAfterCommit(context, await boardSignals(tx, scope.boardId, cardId));
          return { status: 'APPLIED', resultRef: { cardId, boardRevision } };
        });
      },
      cardMoveResultSchema,
    );
  }
}
