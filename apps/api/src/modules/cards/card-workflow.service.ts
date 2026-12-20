import { Injectable } from '@nestjs/common';
import type {
  AssignmentRole,
  CardCancelRequest,
  CardStatus,
  CardTransitionRequest,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { ApiException } from '../../common/http/exception.filter';
import { requireAdmitted, requireNotBeingDeleted, registerConflict } from '../disputes/case-intake';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import type { Prisma } from '../../generated/prisma/client';
import {
  clockAfterLocks,
  requireWorkspaceMember,
  requireWorkspaceOwner,
  type WorkspaceRef,
} from '../organizations/access';
import type { NotificationEvent } from '../../generated/prisma/client';
import { recordNotifications } from '../notifications/notification-writer';
import { boardSignals, notifiedSignals } from '../realtime/realtime-publisher';
import { anchorChanges, recordTransitionChange, type TransitionChange } from './card-changes';
import { type CardCommandAnswer, CardCommandsService, outcomeOf } from './card-commands.service';
import { closeGap, endOfColumn } from './card-placement';
import {
  findCardScope,
  type LockedCard,
  lockCard,
  requireAssigned,
  requireNotHeld,
} from './card-policy';
import {
  classifyStale,
  COMMAND_WRITE_SETS,
  invalidatingChange,
  statusAtBase,
  statusBefore,
} from './card-staleness';
import { verifyCardContext } from './context-ref';

// The workflow transitions of FR-16 (System Design §5.1), in the command order of
// card-commands.service.ts. Inside the receipt the checks run as step 1 then steps 2 and 3 of
// System Design §4.8.2: step 1, judged on the current state, is the actor's assignment, the
// workspace, the board, the hold of an invalid assignment (FR-20) and the review policy; then the
// stale rule; then whether the step applies to the card's status. Cancellation (FR-32) follows the
// same order with the owner's authority and without the hold: an owner may cancel a held card.

export type TransitionCommand = Exclude<keyof typeof COMMAND_WRITE_SETS, 'card.cancel'>;

/** The statuses a Workspace Owner may cancel from (FR-32: an unfinished card). */
const UNFINISHED: readonly CardStatus[] = ['TO_DO', 'IN_PROGRESS', 'AWAITING_REVIEW', 'IN_REVIEW'];

interface Transition {
  /** The assignment whose holder takes the step (FR-16, FR-17). */
  readonly role: AssignmentRole;
  readonly from: CardStatus;
  readonly to: CardStatus;
  readonly changeType: TransitionChange['changeType'];
  /** The review policy the step exists in. */
  readonly reviewRequired: boolean | 'either';
}

/** FR-16's table: the only steps a workflow command takes. */
export const TRANSITIONS = {
  'card.start': {
    role: 'ASSIGNEE',
    from: 'TO_DO',
    to: 'IN_PROGRESS',
    changeType: 'STARTED',
    reviewRequired: 'either',
  },
  'card.complete': {
    role: 'ASSIGNEE',
    from: 'IN_PROGRESS',
    to: 'DONE',
    changeType: 'COMPLETED',
    reviewRequired: false,
  },
  'card.submit': {
    role: 'ASSIGNEE',
    from: 'IN_PROGRESS',
    to: 'AWAITING_REVIEW',
    changeType: 'SUBMITTED',
    reviewRequired: true,
  },
  'card.begin-review': {
    role: 'REVIEWER',
    from: 'AWAITING_REVIEW',
    to: 'IN_REVIEW',
    changeType: 'REVIEW_STARTED',
    reviewRequired: true,
  },
  'card.request-revision': {
    role: 'REVIEWER',
    from: 'IN_REVIEW',
    to: 'IN_PROGRESS',
    changeType: 'REVISION_REQUESTED',
    reviewRequired: true,
  },
  'card.approve': {
    role: 'REVIEWER',
    from: 'IN_REVIEW',
    to: 'DONE',
    changeType: 'APPROVED',
    reviewRequired: true,
  },
} as const satisfies Record<TransitionCommand, Transition>;

/**
 * FR-25: who is told of a status change. A step missing here tells no one (start, completion
 * without review, the start of a review). The actor is left out by the writer.
 */
const NOTIFIED: Partial<
  Record<
    TransitionChange['changeType'],
    { readonly eventType: NotificationEvent; readonly to: readonly AssignmentRole[] }
  >
> = {
  SUBMITTED: { eventType: 'SUBMITTED_FOR_REVIEW', to: ['REVIEWER'] },
  REVISION_REQUESTED: { eventType: 'REVISION_REQUESTED', to: ['ASSIGNEE'] },
  APPROVED: { eventType: 'APPROVED', to: ['ASSIGNEE'] },
  CANCELLED: { eventType: 'CARD_CANCELLED', to: ['ASSIGNEE', 'REVIEWER'] },
};

/** A transition body: the work summary of a submission or a completion, the revision's reason. */
export type TransitionInput = CardTransitionRequest & {
  readonly workSummary?: string;
  readonly reason?: string;
};

@Injectable()
export class CardWorkflowService {
  constructor(
    private readonly commands: CardCommandsService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Takes one step of FR-16 for the holder of its assignment. Locks the organization and the
   * workspace rows FOR SHARE, the board row FOR UPDATE (the positions and the revision) and the
   * card row FOR UPDATE. Applied: the card moves to the end of its new column and its old column
   * closes up; one change records the step with its text; `version` and `boardRevision` advance;
   * a request for revision sets the revision indicator and every other step clears it (FR-19);
   * a completion or an approval records the card's outcome and its effective completion time.
   * A card with an assignment on hold answers ASSIGNMENT_ON_HOLD.
   */
  transition(
    command: TransitionCommand,
    userId: string,
    cardId: string,
    input: TransitionInput,
  ): Promise<CardCommandAnswer> {
    const step = TRANSITIONS[command];
    return this.move(command, userId, cardId, input, step, async (tx, workspace, card) => {
      await requireAssigned(tx, workspace.id, card, step.role, userId);
      if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
      if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
      await requireNotBeingDeleted(tx, cardId);
      await requireNotHeld(tx, workspace.id, card);
      if (step.reviewRequired !== 'either' && step.reviewRequired !== card.reviewRequired) {
        throw new ApiException('CARD_TRANSITION_NOT_ALLOWED');
      }
      // Not allowed from the status at its base either: its own refusal below, never a conflict.
      // A step valid at its base and invalid now conflicts with the change that made it invalid
      // (System Design §4.8.2 step 4). One that is valid now conflicts with the earliest
      // overlapping change, although it was not allowed at its base: it overlaps what another wrote.
      await classifyStale(
        tx,
        cardId,
        card.version,
        await verifyCardContext(tx, this.config, userId, cardId, input),
        COMMAND_WRITE_SETS[command],
        {
          refusedAtBase: (later) =>
            card.status !== step.from && statusAtBase(card.status, later) !== step.from
              ? new ApiException('CARD_TRANSITION_NOT_ALLOWED')
              : null,
          invalidatedBy: (later) =>
            card.status === step.from
              ? undefined
              : invalidatingChange(
                  later,
                  card.status,
                  statusBefore,
                  (status) => status === step.from,
                ),
        },
      );
      await requireAdmitted(tx, cardId);
      if (card.status !== step.from) throw new ApiException('CARD_TRANSITION_NOT_ALLOWED');
    });
  }

  /**
   * Cancels an unfinished card for any effective Workspace Owner, assigned or not (FR-32), under
   * the locks of a transition. Applied: the card goes to the end of the Cancelled column with the
   * reason in its CANCELLED change, which becomes the card's outcome; the revision indicator is
   * cleared; `version` and `boardRevision` advance. The dispute window of the cancellation is the
   * change's own.
   */
  cancel(userId: string, cardId: string, input: CardCancelRequest): Promise<CardCommandAnswer> {
    const step = { changeType: 'CANCELLED', to: 'CANCELLED' } as const;
    return this.move('card.cancel', userId, cardId, input, step, async (tx, workspace, card) => {
      await requireWorkspaceOwner(tx, workspace, userId);
      if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
      if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
      await requireNotBeingDeleted(tx, cardId);
      await classifyStale(
        tx,
        cardId,
        card.version,
        await verifyCardContext(tx, this.config, userId, cardId, input),
        COMMAND_WRITE_SETS['card.cancel'],
        {
          refusedAtBase: (later) =>
            !UNFINISHED.includes(card.status) &&
            !UNFINISHED.includes(statusAtBase(card.status, later))
              ? new ApiException('CARD_TRANSITION_NOT_ALLOWED')
              : null,
          invalidatedBy: (later) =>
            UNFINISHED.includes(card.status)
              ? undefined
              : invalidatingChange(later, card.status, statusBefore, (status) =>
                  UNFINISHED.includes(status),
                ),
        },
      );
      await requireAdmitted(tx, cardId);
      if (!UNFINISHED.includes(card.status)) throw new ApiException('CARD_TRANSITION_NOT_ALLOWED');
    });
  }

  /**
   * The shared run of a status change: the command order of card-commands.service.ts with
   * `checks` inside the receipt, then the move from the card's current status to `step.to`.
   */
  private move(
    command: TransitionCommand | 'card.cancel',
    userId: string,
    cardId: string,
    input: TransitionInput,
    step: { readonly changeType: TransitionChange['changeType']; readonly to: CardStatus },
    checks: (
      tx: Prisma.TransactionClient,
      workspace: WorkspaceRef,
      card: LockedCard,
    ) => Promise<void>,
  ): Promise<CardCommandAnswer> {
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
          () => checks(tx, scope.workspace, card),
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
        const changeId = await recordTransitionChange(tx, {
          cardId,
          actorUserId: userId,
          changeType: step.changeType,
          fromStatus: card.status,
          toStatus: step.to,
          workSummary: input.workSummary ?? null,
          reason: input.reason ?? null,
          baseVersion: input.expectedVersion,
          resultingVersion: version,
          at,
        });
        changeIds.push(changeId);
        const rule = NOTIFIED[step.changeType];
        const told =
          rule === undefined
            ? []
            : await recordNotifications(tx, {
                eventType: rule.eventType,
                cardId,
                cardChangeId: changeId,
                actorUserId: userId,
                recipientUserIds: rule.to.map((role) =>
                  role === 'ASSIGNEE' ? card.assigneeUserId : card.reviewerUserId,
                ),
                at,
              });
        const done = step.to === 'DONE';
        const outcomeSet = done || step.to === 'CANCELLED';
        // The completion time is provisional until the anchor: a DONE card must hold one.
        await tx.$executeRaw`
          UPDATE cards
             SET status = ${step.to}::card_status,
                 column_position = ${endOfColumn(scope.boardId, step.to)},
                 version = ${version},
                 revision_requested = ${step.changeType === 'REVISION_REQUESTED'},
                 effective_completed_at = CASE WHEN ${done} THEN ${at}
                                               ELSE effective_completed_at END,
                 outcome_change_id = CASE WHEN ${outcomeSet} THEN ${changeId}::uuid
                                          ELSE outcome_change_id END,
                 updated_at = ${at}
           WHERE id = ${cardId}::uuid`;
        await closeGap(tx, scope.boardId, card.status, card.columnPosition);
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
    });
  }
}
