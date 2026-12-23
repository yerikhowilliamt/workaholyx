import { Injectable } from '@nestjs/common';
import type { CardReplaceAssignmentRequest } from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { ApiException } from '../../common/http/exception.filter';
import {
  registerConflict,
  requireAdmittedOrHandlerRepair,
  requireNotBeingDeleted,
} from '../disputes/case-intake';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import {
  clockAfterLocks,
  requireWorkspaceMember,
  requireWorkspaceOwner,
} from '../organizations/access';
import { recordNotifications } from '../notifications/notification-writer';
import { boardSignals, notifiedSignals } from '../realtime/realtime-publisher';
import { anchorChanges, recordReplacementChange } from './card-changes';
import { type CardCommandAnswer, CardCommandsService, outcomeOf } from './card-commands.service';
import {
  effectiveMembers,
  findCardScope,
  heldRolesOf,
  invalidRoles,
  type LockedCard,
  lockCard,
  replacementReason,
} from './card-policy';
import {
  assignmentsAtBase,
  classifyStale,
  invalidatingChange,
  type LaterChange,
  statusAtBase,
  statusBefore,
} from './card-staleness';
import { verifyCardContext } from './context-ref';

// The replacement of FR-20, in the command order of card-commands.service.ts. Inside the receipt:
// the owner's authority, the workspace and the board (step 1 of System Design §4.8.2); the stale
// rule on the role the body names; the role must be on hold; the new holder must satisfy the
// creation rules for it. A replacement behind the card's version that fails the last two only
// because of a change since its base is a conflict with that change (step 4), not a refusal. The hold check of the other commands does
// not apply: replacement is how a hold ends. During an open case only its handler may replace
// (FR-37): the change is recorded against the case, advances its `caseRevision` and leaves the
// status and the case as they are; the other commands stay frozen.

@Injectable()
export class CardAssignmentsService {
  constructor(
    private readonly commands: CardCommandsService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Replaces the held assignment of `role` with `newUserId`, for an effective Workspace Owner,
   * who may name themselves, under the locks of a transition. Applied: one ASSIGNMENT_REPLACED
   * change with one assignment row holding the previous and the new user and the reason derived
   * from the previous holder's memberships; status, revision indicator and earlier changes stay;
   * `version` and `boardRevision` advance. A role that is not on hold answers
   * REPLACEMENT_NOT_ALLOWED, a new user who breaks the creation rules ASSIGNMENT_INVALID on
   * `body.newUserId`.
   */
  replace(
    userId: string,
    cardId: string,
    input: CardReplaceAssignmentRequest,
  ): Promise<CardCommandAnswer> {
    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: 'card.replace-assignment',
      payloadHash: payloadHash('card.replace-assignment', { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    const target = { operationId: input.operationId, cardId };
    return this.commands.runRecordable(
      'card.replace-assignment',
      userId,
      target,
      async (context) => {
        const { tx } = context;
        const scope = await findCardScope(tx, cardId);
        const card = await lockCard(context, scope);
        await requireWorkspaceMember(tx, scope.workspace, userId);

        const changeIds: string[] = [];
        // The open case the caller repairs during, when they are its handler (FR-37).
        const repair: { caseId: string | null } = { caseId: null };
        const outcome = await executeOnce(tx, intent, async () => {
          const { role, newUserId } = input;
          const previousUserId = role === 'ASSIGNEE' ? card.assigneeUserId : card.reviewerUserId;
          const members = await effectiveMembers(tx, scope.workspace.id);
          const refusal = await outcomeOf(
            async () => {
              await requireWorkspaceOwner(tx, scope.workspace, userId);
              if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
              if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
              await requireNotBeingDeleted(tx, cardId);
              // Judged on the current state, and on the state at the base: the status and the
              // assignments the later changes replaced. Valid at the base and invalid now only
              // because of a later change is step 4 of System Design §4.8.2 (a conflict with that
              // change); invalid at the base already answers its own refusal.
              const refusalOn = (state: LockedCard): ApiException | null => {
                if (!heldRolesOf(members, card.reviewRequired, state).includes(role)) {
                  return new ApiException('REPLACEMENT_NOT_ALLOWED');
                }
                const next =
                  role === 'ASSIGNEE'
                    ? { ...state, assigneeUserId: newUserId }
                    : { ...state, reviewerUserId: newUserId };
                return invalidRoles(members, card.reviewRequired, next).includes(role)
                  ? new ApiException('ASSIGNMENT_INVALID', 'body.newUserId')
                  : null;
              };
              const baseState = (changes: readonly LaterChange[]): LockedCard => ({
                ...assignmentsAtBase(card, changes),
                status: statusAtBase(card.status, changes),
              });
              const refusedNow = refusalOn(card);
              const { refusalAtBase } = await classifyStale(
                tx,
                cardId,
                card.version,
                await verifyCardContext(tx, this.config, userId, cardId, input),
                [role],
                {
                  refusedAtBase: (changes) =>
                    refusedNow === null ? null : refusalOn(baseState(changes)),
                  invalidatedBy: (changes) =>
                    refusedNow === null
                      ? undefined
                      : invalidatingChange(
                          changes,
                          {
                            assigneeUserId: card.assigneeUserId,
                            reviewerUserId: card.reviewerUserId,
                            status: card.status,
                          },
                          (after, change) => ({
                            status: statusBefore(after.status, change),
                            assigneeUserId:
                              change.replaced.find((row) => row.role === 'ASSIGNEE')
                                ?.previousUserId ?? after.assigneeUserId,
                            reviewerUserId:
                              change.replaced.find((row) => row.role === 'REVIEWER')
                                ?.previousUserId ?? after.reviewerUserId,
                          }),
                          (state) => refusalOn({ ...card, ...state }) === null,
                        ),
                },
              );
              repair.caseId = await requireAdmittedOrHandlerRepair(tx, cardId, userId);
              if (refusedNow !== null) throw refusalAtBase ?? refusedNow;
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
                  command: 'card.replace-assignment',
                  body: input,
                  cardVersion: card.version,
                  found,
                },
              ),
          );
          if (refusal !== null) return refusal;
          if (previousUserId === null) throw new Error('A held assignment names its holder.');

          const reason = await replacementReason(
            tx,
            scope.workspace.id,
            members,
            card.reviewRequired,
            role,
            previousUserId,
          );
          if (repair.caseId !== null) {
            await context.lockRows('entity', 'dispute_cases', [repair.caseId], 'UPDATE');
            await tx.$executeRaw`
              UPDATE dispute_cases SET case_revision = case_revision + 1
               WHERE id = ${repair.caseId}::uuid`;
          }
          const at = await clockAfterLocks(tx);
          const version = card.version + 1;
          const changeId = await recordReplacementChange(tx, {
            cardId,
            actorUserId: userId,
            role,
            previousUserId,
            newUserId,
            reason,
            baseVersion: input.expectedVersion,
            resultingVersion: version,
            ...(repair.caseId === null ? {} : { duringCaseId: repair.caseId }),
            at,
          });
          changeIds.push(changeId);
          // Only the new holder is told, not the replaced one (FR-25).
          const told = await recordNotifications(tx, {
            eventType: 'ASSIGNED',
            cardId,
            cardChangeId: changeId,
            actorUserId: userId,
            recipientUserIds: [newUserId],
            at,
          });
          const assignee = role === 'ASSIGNEE';
          await tx.$executeRaw`
          UPDATE cards
             SET assignee_user_id = CASE WHEN ${assignee} THEN ${newUserId}::uuid
                                         ELSE assignee_user_id END,
                 reviewer_user_id = CASE WHEN ${assignee} THEN reviewer_user_id
                                         ELSE ${newUserId}::uuid END,
                 version = ${version},
                 updated_at = ${at}
           WHERE id = ${cardId}::uuid`;
          await tx.$executeRaw`
          UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${scope.boardId}::uuid`;
          this.commands.signalAfterCommit(context, [
            ...(await boardSignals(tx, scope.boardId, cardId)),
            ...(await notifiedSignals(tx, scope.workspace, told)),
          ]);
          return { status: 'APPLIED', resultRef: { cardId, version } };
        });
        await anchorChanges(
          tx,
          input.operationId,
          changeIds,
          this.config.values.windowAnchorGraceSeconds,
        );
        return outcome;
      },
    );
  }
}
