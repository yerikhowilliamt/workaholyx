import { Injectable } from '@nestjs/common';
import type { CardRequestDeletionRequest } from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { ApiException } from '../../common/http/exception.filter';
import { registerConflict, requireNotBeingDeleted } from '../disputes/case-intake';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import {
  clockAfterLocks,
  requireWorkspaceMember,
  requireWorkspaceOwner,
} from '../organizations/access';
import { boardSignals } from '../realtime/realtime-publisher';
import { anchorChanges, recordDeletionRequestChange } from './card-changes';
import { type CardCommandAnswer, CardCommandsService, outcomeOf } from './card-commands.service';
import { findCardScope, lockCard } from './card-policy';
import { classifyStale, invalidatingChange, statusAtBase, statusBefore } from './card-staleness';
import { verifyCardContext } from './context-ref';

// The permanent-deletion request of FR-33 (System Design §5.2, §5.4.2 step 1 is the finalizer's),
// in the command order of card-commands.service.ts with the chain of a card write. It shares the
// status element with the workflow commands (System Design §4.8.2 "Write sets"), so a start that
// committed after the actor's context is a conflict, not a refusal.

@Injectable()
export class CardDeletionService {
  constructor(
    private readonly commands: CardCommandsService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Requests the permanent deletion of a card that was never started, for an effective Workspace
   * Owner. Applied: one DELETION_REQUESTED change opens the seven-day window and a `PENDING`
   * request holds the card; `version` and `boardRevision` advance. 409 CARD_BEING_DELETED once a
   * request of the card is authorized; 409 DELETION_NOT_ALLOWED for a card that is not `TO_DO`, was
   * ever started, or has a pending request; 409 CARD_UNDER_CASE while it has an open case. Nobody
   * is notified: FR-25 names no such event.
   */
  request(
    userId: string,
    cardId: string,
    input: CardRequestDeletionRequest,
  ): Promise<CardCommandAnswer> {
    const command = 'card.request-deletion';
    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: command,
      payloadHash: payloadHash(command, { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    const target = { operationId: input.operationId, cardId };
    return this.commands.runRecordable(command, userId, target, async (context) => {
      const { tx } = context;
      const scope = await findCardScope(tx, cardId);
      const card = await lockCard(context, scope);
      await requireWorkspaceMember(tx, scope.workspace, userId);

      const changeIds: string[] = [];
      const outcome = await executeOnce(tx, intent, async () => {
        const refusal = await outcomeOf(
          async () => {
            await requireWorkspaceOwner(tx, scope.workspace, userId);
            if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
            if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
            await requireNotBeingDeleted(tx, cardId);
            await classifyStale(
              tx,
              cardId,
              card.version,
              await verifyCardContext(tx, this.config, userId, cardId, input),
              ['STATUS'],
              {
                refusedAtBase: (later) =>
                  card.status !== 'TO_DO' && statusAtBase(card.status, later) !== 'TO_DO'
                    ? new ApiException('DELETION_NOT_ALLOWED')
                    : null,
                invalidatedBy: (later) =>
                  card.status === 'TO_DO'
                    ? undefined
                    : invalidatingChange(
                        later,
                        card.status,
                        statusBefore,
                        (status) => status === 'TO_DO',
                      ),
              },
            );
            // The request is not an admitting path: a repeat while a request is pending answers
            // DELETION_NOT_ALLOWED (an authorized one was refused by the gate above), and a
            // request based on an older version that conflicts with a change still open is
            // recorded as an objection (registerConflict).
            const [state] = await tx.$queryRaw<
              { openCase: boolean; started: boolean; activeRequest: boolean }[]
            >`
              SELECT EXISTS (SELECT 1 FROM dispute_cases d
                              WHERE d.card_id = c.id AND d.status = 'OPEN') AS "openCase",
                     c.first_started_at IS NOT NULL AS started,
                     EXISTS (SELECT 1 FROM card_deletion_requests r
                              WHERE r.card_id = c.id
                                AND r.status IN ('PENDING', 'PURGE_AUTHORIZED')) AS "activeRequest"
                FROM cards c WHERE c.id = ${cardId}::uuid`;
            if (state?.openCase !== false) throw new ApiException('CARD_UNDER_CASE');
            if (card.status !== 'TO_DO' || state.started || state.activeRequest) {
              throw new ApiException('DELETION_NOT_ALLOWED');
            }
          },
          (found) =>
            registerConflict(
              context,
              (signals) => {
                this.commands.signalAfterCommit(context, signals);
              },
              {
                cardId,
                boardId: scope.boardId,
                workspace: scope.workspace,
                actorUserId: userId,
                command,
                body: input,
                cardVersion: card.version,
                found,
              },
            ),
        );
        if (refusal !== null) return refusal;

        const at = await clockAfterLocks(tx);
        const version = card.version + 1;
        changeIds.push(
          await recordDeletionRequestChange(tx, {
            cardId,
            actorUserId: userId,
            baseVersion: input.expectedVersion,
            resultingVersion: version,
            at,
          }),
        );
        await tx.$executeRaw`
          UPDATE cards SET version = ${version}, updated_at = ${at} WHERE id = ${cardId}::uuid`;
        await tx.$executeRaw`
          UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${scope.boardId}::uuid`;
        this.commands.signalAfterCommit(context, await boardSignals(tx, scope.boardId, cardId));
        return { status: 'APPLIED', resultRef: { cardId, version } };
      });
      await anchorChanges(
        tx,
        input.operationId,
        changeIds,
        this.config.values.windowAnchorGraceSeconds,
      );
      return outcome;
    });
  }
}
