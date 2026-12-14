import { Injectable } from '@nestjs/common';
import {
  type CardCommandResult,
  cardCommandResultSchema,
  type CreateCardRequest,
  type DisputeRecordedResult,
  disputeRecordedResultSchema,
  type InvalidateSignal,
} from '@workaholyx/contracts';
import { z } from 'zod';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction, type TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { type Recorded, recorded } from '../../common/http/envelope.interceptor';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import {
  answerOutcome,
  assertWithinHorizon,
  executeOnce,
  type Intent,
  type Outcome,
  payloadHash,
  type StoredOutcome,
} from '../operations/receipts';
import {
  clockAfterLocks,
  requireWorkspaceMember,
  requireWorkspaceOwner,
} from '../organizations/access';
import { recordNotifications } from '../notifications/notification-writer';
import { boardSignals, notifiedSignals, RealtimePublisher } from '../realtime/realtime-publisher';
import { anchorChanges, recordCreatedChange } from './card-changes';
import { findBoardScope, requireValidAssignments } from './card-policy';
import { ConflictFound } from './card-staleness';

// Card commands (System Design §4.3, §4.8). Every command runs in this order:
//
// 1. Schema (the pipe) and the operation ID's horizon, before the transaction: nothing stored.
// 2. The lock chain of System Design §4.8.3, top-down.
// 3. The target found and readable by the actor under those locks: 404 or 403, nothing stored,
//    so a duplicate reaches only an actor who may still read it (System Design §4.3).
// 4. executeOnce: every check, each refusal stored as REJECTED with its code; then the writes,
//    each change with its anchor job; the receipt completed.
// 5. The anchor of every change, as the last statement (System Design §4.8.1).
//
// One `card.command` line per command, after COMMIT: IDs, the stored status and the code only,
// never a title, a description, a summary, a reason or a comment body.

/** What a card command answers: its result, or a `Recorded` dispute objection (code DISPUTE_RECORDED). */
export type CardCommandAnswer = CardCommandResult | Recorded<DisputeRecordedResult>;

export type CardCommand =
  | 'card.create'
  | 'card.start'
  | 'card.submit'
  | 'card.complete'
  | 'card.begin-review'
  | 'card.request-revision'
  | 'card.approve'
  | 'card.cancel'
  | 'card.request-deletion'
  | 'card.edit-metadata'
  | 'card.replace-assignment'
  | 'card.move'
  | 'card.dispute'
  | 'case.claim'
  | 'case.transfer'
  | 'case.resolve'
  | 'comment.create'
  | 'comment.edit'
  | 'comment.delete'
  | 'attachment.finalize'
  | 'attachment.remove';

/** The IDs a log line carries; creation learns its card ID from the applied outcome. */
export interface CommandTarget {
  readonly operationId: string;
  readonly boardId?: string;
  readonly cardId?: string;
  readonly commentId?: string;
  readonly attachmentId?: string;
}

/**
 * Runs `checks`; a refusal it throws becomes the stored REJECTED outcome, with the path of the
 * field it names. Only checks run here, never a write: a refusal must leave nothing behind.
 */
export async function refusalOf(checks: () => Promise<void>): Promise<Outcome | null> {
  try {
    await checks();
    return null;
  } catch (error: unknown) {
    if (!(error instanceof ApiException)) throw error;
    return error.field === null
      ? { status: 'REJECTED', code: error.code }
      : { status: 'REJECTED', code: error.code, field: error.field };
  }
}

/**
 * As `refusalOf`, for a command that may conflict: a ConflictFound that `checks` throws becomes
 * the outcome `record` writes (the recorded objection, in the same transaction); a refusal
 * becomes its stored REJECTED outcome. Null when `checks` passed.
 */
export async function outcomeOf(
  checks: () => Promise<void>,
  record: (found: ConflictFound) => Promise<Outcome>,
): Promise<Outcome | null> {
  const caught: { found: ConflictFound | null } = { found: null };
  const refusal = await refusalOf(async () => {
    try {
      await checks();
    } catch (error: unknown) {
      if (!(error instanceof ConflictFound)) throw error;
      caught.found = error;
    }
  });
  if (refusal !== null) return refusal;
  return caught.found === null ? null : record(caught.found);
}

@Injectable()
export class CardCommandsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly logger: ApiLogger,
    private readonly publisher: RealtimePublisher,
  ) {}

  /**
   * Registers `signals` to be sent once the transaction commits. Every card and discussion command
   * calls it from inside `executeOnce`, in the branch that applied the command, so a duplicate, a
   * stored refusal and a rollback send nothing (System Design §4.7).
   */
  signalAfterCommit(
    { afterCommit }: TransactionContext,
    signals: readonly InvalidateSignal[],
  ): void {
    afterCommit(() => {
      this.publisher.publish(signals);
    });
  }

  /**
   * Creates a card at the end of the board's To Do column at version 0, for an effective
   * Workspace Owner (FR-14), with its CREATED change and INITIAL assignment rows; marks the
   * workspace's first card (FR-11) and advances `boardRevision`. Locks the organization row FOR
   * SHARE, the workspace row FOR UPDATE (the first-card marker, which a review policy change
   * reads under the same lock) and the board row FOR UPDATE (the position). The card ID is chosen
   * before the receipt, so the receipt names the card it created.
   */
  create(userId: string, boardId: string, input: CreateCardRequest): Promise<CardCommandResult> {
    const cardId = uuidv7();
    const target: CommandTarget = { operationId: input.operationId, boardId };
    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: 'card.create',
      payloadHash: payloadHash('card.create', { boardId }, input),
      targetType: 'board',
      targetId: boardId,
      cardId,
    };
    return this.run('card.create', userId, target, async (context) => {
      const { tx, lockRows } = context;
      const { workspace } = await findBoardScope(tx, boardId);
      await lockRows('organization', 'organizations', [workspace.organizationId], 'SHARE');
      await lockRows('workspace', 'workspaces', [workspace.id], 'UPDATE');
      await lockRows('board', 'boards', [boardId], 'UPDATE');
      await requireWorkspaceMember(tx, workspace, userId);

      const changeIds: string[] = [];
      const outcome = await executeOnce(tx, intent, async () => {
        const reviewerUserId = input.reviewerUserId ?? null;
        const refusal = await refusalOf(async () => {
          await requireWorkspaceOwner(tx, workspace, userId);
          const [state] = await tx.$queryRaw<
            { workspaceStatus: string; reviewRequired: boolean; boardStatus: string }[]
          >`
            SELECT w.status::text AS "workspaceStatus", w.review_required AS "reviewRequired",
                   b.status::text AS "boardStatus"
              FROM boards b JOIN workspaces w ON w.id = b.workspace_id
             WHERE b.id = ${boardId}::uuid`;
          if (state === undefined) throw new Error('The locked board was not read back.');
          if (state.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
          if (state.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
          await requireValidAssignments(
            tx,
            workspace.id,
            state.reviewRequired,
            input.assigneeUserId,
            reviewerUserId,
          );
        });
        if (refusal !== null) return refusal;

        const at = await clockAfterLocks(tx);
        await tx.$executeRaw`
          INSERT INTO cards (id, board_id, workspace_id, title, description, status, priority,
                             due_at, assignee_user_id, reviewer_user_id, column_position,
                             created_by_user_id, created_at, updated_at)
          SELECT ${cardId}::uuid, ${boardId}::uuid, ${workspace.id}::uuid, ${input.title},
                 ${input.description ?? null}, 'TO_DO',
                 ${input.priority ?? 'NORMAL'}::card_priority, ${input.dueAt ?? null}::timestamptz,
                 ${input.assigneeUserId}::uuid, ${reviewerUserId}::uuid,
                 COALESCE(MAX(column_position) + 1, 0), ${userId}::uuid, ${at}, ${at}
            FROM cards WHERE board_id = ${boardId}::uuid AND status = 'TO_DO'`;
        await tx.$executeRaw`
          UPDATE workspaces SET first_card_created_at = ${at}
           WHERE id = ${workspace.id}::uuid AND first_card_created_at IS NULL`;
        await tx.$executeRaw`
          UPDATE boards SET board_revision = board_revision + 1 WHERE id = ${boardId}::uuid`;
        const changeId = await recordCreatedChange(tx, {
          cardId,
          actorUserId: userId,
          assigneeUserId: input.assigneeUserId,
          reviewerUserId,
          at,
        });
        changeIds.push(changeId);
        // A person named at creation is newly assigned (FR-25); the creator is never told.
        const told = await recordNotifications(tx, {
          eventType: 'ASSIGNED',
          cardId,
          cardChangeId: changeId,
          actorUserId: userId,
          recipientUserIds: [input.assigneeUserId, reviewerUserId],
          at,
        });
        // The card has no subscriber yet: its board shows it.
        this.signalAfterCommit(context, [
          ...(await boardSignals(tx, boardId)),
          ...(await notifiedSignals(tx, workspace, told)),
        ]);
        return { status: 'APPLIED', resultRef: { cardId, version: 0 } };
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

  /**
   * Checks the operation ID's horizon, runs the command's transaction and answers its outcome
   * after COMMIT, so a stored refusal stays stored. The log line reads `target` once the
   * transaction has ended: after COMMIT, or after the rollback of a refusal that is not stored.
   * Every card command runs here.
   */
  run(
    command: CardCommand,
    userId: string,
    target: CommandTarget,
    work: (context: TransactionContext) => Promise<StoredOutcome>,
  ): Promise<CardCommandResult> {
    return this.runWith(command, userId, target, work, cardCommandResultSchema);
  }

  /**
   * As `run`, for a command that may conflict with a change of the card (System Design §4.8.2
   * step 4): its answer is `{ cardId, version }` when applied, and a `Recorded` answer (code
   * `DISPUTE_RECORDED`, status 200) when it became an objection.
   */
  runRecordable(
    command: CardCommand,
    userId: string,
    target: CommandTarget,
    work: (context: TransactionContext) => Promise<StoredOutcome>,
  ): Promise<CardCommandAnswer> {
    return this.runRecordableWith(command, userId, target, work, {
      applied: cardCommandResultSchema,
      recorded: disputeRecordedResultSchema,
    });
  }

  /**
   * As `runRecordable`, for a command whose answers are not the card's: `schemas.applied` for an
   * applied command and `schemas.recorded` (which names the case) for a recorded one, as a comment
   * edit or delete or a file command answers.
   */
  async runRecordableWith<A, R extends { readonly caseId: string }>(
    command: CardCommand,
    userId: string,
    target: CommandTarget,
    work: (context: TransactionContext) => Promise<StoredOutcome>,
    schemas: { readonly applied: z.ZodType<A>; readonly recorded: z.ZodType<R> },
  ): Promise<A | Recorded<R>> {
    const answer = await this.runWith(
      command,
      userId,
      target,
      work,
      z.union([schemas.recorded, schemas.applied]),
    );
    return typeof answer === 'object' && answer !== null && 'caseId' in answer
      ? recorded(answer as R)
      : answer;
  }

  /** As `run`, for a command whose answer is not `{ cardId, version }`. */
  async runWith<T>(
    command: CardCommand,
    userId: string,
    target: CommandTarget,
    work: (context: TransactionContext) => Promise<StoredOutcome>,
    answer: z.ZodType<T>,
  ): Promise<T> {
    let outcome: StoredOutcome;
    try {
      assertWithinHorizon(target.operationId, Date.now(), this.config.values.operationIds);
      outcome = await runInTransaction(this.prisma, work, { label: command });
    } catch (error: unknown) {
      if (error instanceof ApiException) this.log(command, userId, target, null, error.code);
      throw error;
    }
    const code =
      outcome.status === 'APPLIED'
        ? 'OK'
        : outcome.status === 'DISPUTE_RECORDED'
          ? 'DISPUTE_RECORDED'
          : outcome.status === 'REJECTED'
            ? outcome.code
            : 'OPERATION_NOT_APPLIED';
    const applied =
      outcome.status === 'APPLIED' || outcome.status === 'DISPUTE_RECORDED'
        ? outcome.resultRef.cardId
        : undefined;
    const cardId = typeof applied === 'string' ? applied : target.cardId;
    this.log(command, userId, { ...target, cardId }, outcome.status, code);
    return answer.parse(answerOutcome(outcome));
  }

  /**
   * Logs a refusal a command answers before its transaction, as `runWith` logs one inside it, then
   * rethrows it. An error that is not an ApiException is rethrown unlogged, as there.
   */
  refuseBefore(command: CardCommand, userId: string, target: CommandTarget, error: unknown): never {
    if (error instanceof ApiException) this.log(command, userId, target, null, error.code);
    throw error;
  }

  private log(
    command: CardCommand,
    userId: string,
    target: CommandTarget,
    status: StoredOutcome['status'] | null,
    code: string,
  ): void {
    this.logger.write(
      status === 'APPLIED' || status === 'DISPUTE_RECORDED' ? 'info' : 'warn',
      { event: 'card.command', command, status, code, userId, ...target },
      'Card command',
    );
  }
}
