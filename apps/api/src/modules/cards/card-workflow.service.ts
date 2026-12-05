import { Injectable } from '@nestjs/common';
import type {
  AssignmentRole,
  CardCommandResult,
  CardStatus,
  CardTransitionRequest,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { ApiException } from '../../common/http/exception.filter';
import { executeOnce, type Intent, payloadHash } from '../operations/receipts';
import { clockAfterLocks, requireWorkspaceMember } from '../organizations/access';
import { anchorChanges, recordTransitionChange, type TransitionChange } from './card-changes';
import { CardCommandsService, refusalOf } from './card-commands.service';
import { closeGap, endOfColumn } from './card-placement';
import { findCardScope, lockCard, requireAssigned } from './card-policy';
import { COMMAND_WRITE_SETS, refuseStale } from './card-staleness';

// The workflow transitions of FR-16 (System Design §5.1), in the command order of
// card-commands.service.ts. Inside the receipt the checks run as step 1 then steps 2 and 3 of
// System Design §4.8.2: the actor's assignment, the workspace, the board and the review policy,
// none of which a change since the base can alter; then the stale rule; then whether the step
// applies to the card's status. Not checked yet: the hold of an invalid assignment (FR-20).

export type TransitionCommand = keyof typeof COMMAND_WRITE_SETS;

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
   */
  transition(
    command: TransitionCommand,
    userId: string,
    cardId: string,
    input: TransitionInput,
  ): Promise<CardCommandResult> {
    const step = TRANSITIONS[command];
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
    return this.commands.run(command, userId, target, async (context) => {
      const { tx } = context;
      const scope = await findCardScope(tx, cardId);
      const card = await lockCard(context, scope);
      await requireWorkspaceMember(tx, scope.workspace, userId);

      const changeIds: string[] = [];
      const outcome = await executeOnce(tx, intent, async () => {
        const refusal = await refusalOf(async () => {
          await requireAssigned(tx, scope.workspace.id, card, step.role, userId);
          if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
          if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
          if (step.reviewRequired !== 'either' && step.reviewRequired !== card.reviewRequired) {
            throw new ApiException('CARD_TRANSITION_NOT_ALLOWED');
          }
          await refuseStale(
            tx,
            cardId,
            card.version,
            input.expectedVersion,
            COMMAND_WRITE_SETS[command],
          );
          if (card.status !== step.from) throw new ApiException('CARD_TRANSITION_NOT_ALLOWED');
        });
        if (refusal !== null) return refusal;

        const at = await clockAfterLocks(tx);
        const version = card.version + 1;
        const changeId = await recordTransitionChange(tx, {
          cardId,
          actorUserId: userId,
          changeType: step.changeType,
          fromStatus: step.from,
          toStatus: step.to,
          workSummary: input.workSummary ?? null,
          reason: input.reason ?? null,
          baseVersion: input.expectedVersion,
          resultingVersion: version,
          at,
        });
        changeIds.push(changeId);
        const done = step.to === 'DONE';
        // The completion time is provisional until the anchor: a DONE card must hold one.
        await tx.$executeRaw`
          UPDATE cards
             SET status = ${step.to}::card_status,
                 column_position = ${endOfColumn(scope.boardId, step.to)},
                 version = ${version},
                 revision_requested = ${step.changeType === 'REVISION_REQUESTED'},
                 effective_completed_at = CASE WHEN ${done} THEN ${at}
                                               ELSE effective_completed_at END,
                 outcome_change_id = CASE WHEN ${done} THEN ${changeId}::uuid
                                          ELSE outcome_change_id END,
                 updated_at = ${at}
           WHERE id = ${cardId}::uuid`;
        await closeGap(tx, scope.boardId, step.from, card.columnPosition);
        await tx.$executeRaw`
          UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${scope.boardId}::uuid`;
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
