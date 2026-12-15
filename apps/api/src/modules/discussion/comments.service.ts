import { Injectable } from '@nestjs/common';
import {
  type CommentCommandResult,
  commentCommandResultSchema,
  type CommentDisputeRecordedResult,
  commentDisputeRecordedResultSchema,
  type CommentItem,
  type CommentVersionItem,
  type CreateCommentRequest,
  type DeleteCommentRequest,
  type EditCommentRequest,
  type PageQuery,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import type { TransactionContext } from '../../common/database/transaction';
import type { Recorded } from '../../common/http/envelope.interceptor';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import type { Prisma } from '../../generated/prisma/client';
import { anchorChanges, enqueueAnchorJob } from '../cards/card-changes';
import { CardCommandsService, outcomeOf, refusalOf } from '../cards/card-commands.service';
import { findCardScope } from '../cards/card-policy';
import { classifyStale, commentElement } from '../cards/card-staleness';
import { signContext, verifyCommentContext } from '../cards/context-ref';
import {
  registerConflict,
  requireNotBeingDeleted,
  withObjectionChain,
} from '../disputes/case-intake';
import { executeOnce, type Intent, type Outcome, payloadHash } from '../operations/receipts';
import { clockAfterLocks, type PolicyDb, requireWorkspaceMember } from '../organizations/access';
import { type Page, toPage } from '../organizations/organizations.service';
import { inReadOnlySnapshot } from '../workspaces/board-summary.service';
import {
  type DiscussedCard,
  findCommentScope,
  lockDiscussedCard,
  requireAuthor,
  requireCommenter,
} from './discussion-policy';
import { cardSignal } from '../realtime/realtime-publisher';

// Comments (FR-23), in the command order of card-commands.service.ts. A creation records no card
// change (ERD §2.4). An edit or a delete is a card change with its own anchor and anchor job
// (D-22) that leaves the card version and `boardRevision` as they were. It is classified over the
// changes of that comment after the context's last change sequence (System Design §4.8.2): one that
// overlaps a change that can still be disputed is recorded as an objection of the card's case
// (DISPUTE_RECORDED), one that overlaps a settled change answers STALE_FINAL. Comments are never
// frozen by a case (FR-23). No body ever reaches a receipt, a job or a log line.

/** What an edit or a delete answers: its result, or the objection it was recorded as. */
export type CommentCommandAnswer = CommentCommandResult | Recorded<CommentDisputeRecordedResult>;

/** The comment under its row lock, with the text of its current version. */
interface LockedComment {
  readonly authorUserId: string;
  readonly currentVersionNo: number;
  readonly deletedAt: Date | null;
  readonly body: string;
}

interface CommentRow {
  readonly id: string;
  readonly author: { id: string; name: string };
  readonly createdAt: Date;
  readonly versionNo: number;
  readonly versionCreatedAt: Date;
  readonly deletedAt: Date | null;
  readonly body: string;
}

interface VersionRow {
  readonly id: string;
  readonly versionNo: number;
  readonly body: string;
  readonly createdAt: Date;
}

@Injectable()
export class CommentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly commands: CardCommandsService,
  ) {}

  /**
   * Adds a comment at version 1 for a person who may comment on the card (discussion-policy.ts),
   * in any card status, on an active board of an active workspace. The comment ID is chosen
   * before the receipt, so the receipt names the comment it created.
   */
  create(
    userId: string,
    cardId: string,
    input: CreateCommentRequest,
  ): Promise<CommentCommandResult> {
    const commentId = uuidv7();
    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: 'comment.create',
      payloadHash: payloadHash('comment.create', { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    // The log names the comment only once the receipt holds one: a refusal created none, and a
    // duplicate answers the comment of its first attempt.
    const target: { operationId: string; cardId: string; commentId?: string } = {
      operationId: input.operationId,
      cardId,
    };
    return this.commands.runWith(
      'comment.create',
      userId,
      target,
      async (context) => {
        const { tx } = context;
        const scope = await findCardScope(tx, cardId);
        const card = await lockDiscussedCard(context, scope, 'SHARE');
        await requireWorkspaceMember(tx, scope.workspace, userId);
        const outcome = await executeOnce(tx, intent, async (): Promise<Outcome> => {
          const refusal = await refusalOf(async () => {
            await requireCommenter(tx, scope.workspace.id, card, userId);
            requireWritable(card);
            await requireNotBeingDeleted(tx, cardId);
          });
          if (refusal !== null) return refusal;
          const at = await clockAfterLocks(tx);
          await tx.$executeRaw`
            INSERT INTO comments (id, card_id, author_user_id, current_version_no, created_at)
            VALUES (${commentId}::uuid, ${cardId}::uuid, ${userId}::uuid, 1, ${at})`;
          await tx.$executeRaw`
            INSERT INTO comment_versions (id, comment_id, version_no, body, created_at)
            VALUES (${uuidv7()}::uuid, ${commentId}::uuid, 1, ${input.body.toWellFormed()},
                    ${at})`;
          this.commands.signalAfterCommit(context, [cardSignal(cardId)]);
          return { status: 'APPLIED', resultRef: { commentId, versionNo: 1 } };
        });
        if (outcome.status === 'APPLIED') target.commentId = String(outcome.resultRef.commentId);
        return outcome;
      },
      commentCommandResultSchema,
    );
  }

  /**
   * The author's new text as the comment's next version, with one COMMENT_EDITED change that
   * names it. COMMENT_UNCHANGED when the text is the current version's.
   */
  edit(
    userId: string,
    commentId: string,
    input: EditCommentRequest,
  ): Promise<CommentCommandAnswer> {
    const body = input.body.toWellFormed();
    const unchanged = () => new ApiException('COMMENT_UNCHANGED');
    return this.change(
      'comment.edit',
      userId,
      commentId,
      input,
      (comment) => (comment.body === body ? unchanged() : null),
      (comment, baseBody) => (comment.body === body && baseBody === body ? unchanged() : null),
      async (tx, comment, at) => {
        const versionId = uuidv7();
        const versionNo = comment.currentVersionNo + 1;
        await tx.$executeRaw`
          INSERT INTO comment_versions (id, comment_id, version_no, body, created_at)
          VALUES (${versionId}::uuid, ${commentId}::uuid, ${versionNo}, ${body}, ${at})`;
        await tx.$executeRaw`
          UPDATE comments SET current_version_no = ${versionNo} WHERE id = ${commentId}::uuid`;
        return { versionNo, versionId };
      },
    );
  }

  /** Marks the comment deleted, with one COMMENT_DELETED change; every version is kept (AC-28). */
  delete(
    userId: string,
    commentId: string,
    input: DeleteCommentRequest,
  ): Promise<CommentCommandAnswer> {
    return this.change(
      'comment.delete',
      userId,
      commentId,
      input,
      () => null,
      () => null,
      async (tx, comment, at) => {
        await tx.$executeRaw`UPDATE comments SET deleted_at = ${at} WHERE id = ${commentId}::uuid`;
        return { versionNo: comment.currentVersionNo, versionId: null };
      },
    );
  }

  /**
   * An edit or a delete: the lock chain with the card and the comment FOR UPDATE; the read check;
   * inside the receipt the author rule, the workspace, the board, the observed context, the
   * classification (steps 2 to 5), the comment's version, then the command's own refusal; then its
   * writes and the change, anchored as the last statement. The board is held FOR SHARE; a conflict
   * to record runs the command again with it FOR UPDATE (`withObjectionChain`).
   *
   * `refuse` is the command's refusal on the comment now; `refuseAtBase` the one it deserved on the
   * comment as the sender saw it, given that comment's text at the base version. A command refused
   * by both is its own refusal, never a conflict (System Design §4.8.2 step 1).
   */
  private change(
    command: 'comment.edit' | 'comment.delete',
    userId: string,
    commentId: string,
    input: EditCommentRequest | DeleteCommentRequest,
    refuse: (comment: LockedComment) => ApiException | null,
    refuseAtBase: (comment: LockedComment, baseBody: string | undefined) => ApiException | null,
    write: (
      tx: Prisma.TransactionClient,
      comment: LockedComment,
      at: Prisma.Sql,
    ) => Promise<{ versionNo: number; versionId: string | null }>,
  ): Promise<CommentCommandAnswer> {
    // runWith logs once the transaction has ended, committed or rolled back, so the comment's card,
    // set inside it, reaches the log line; a comment never moves to another card.
    const target: { operationId: string; commentId: string; cardId?: string } = {
      operationId: input.operationId,
      commentId,
    };
    return withObjectionChain((board) =>
      this.commands.runRecordableWith(
        command,
        userId,
        target,
        async (context: TransactionContext) => {
          const { tx, lockRows } = context;
          const scope = await findCommentScope(tx, commentId);
          target.cardId = scope.cardId;
          const card = await lockDiscussedCard(context, scope, 'UPDATE', board);
          await lockRows('entity', 'comments', [commentId], 'UPDATE');
          const comment = await lockedComment(tx, commentId);
          await requireWorkspaceMember(tx, scope.workspace, userId);
          const intent: Intent = {
            operationId: input.operationId,
            actorUserId: userId,
            commandType: command,
            payloadHash: payloadHash(command, { commentId }, input),
            targetType: 'comment',
            targetId: commentId,
            cardId: scope.cardId,
          };
          const changeIds: string[] = [];
          const outcome = await executeOnce(tx, intent, async (): Promise<Outcome> => {
            const refusal = await outcomeOf(
              async () => {
                await requireAuthor(tx, scope.workspace.id, card, comment.authorUserId, userId);
                requireWritable(card);
                await requireNotBeingDeleted(tx, scope.cardId);
                const observed = await verifyCommentContext(
                  tx,
                  this.config,
                  userId,
                  scope.cardId,
                  commentId,
                  input,
                );
                const baseBody =
                  input.expectedVersionNo === comment.currentVersionNo
                    ? comment.body
                    : await versionBody(tx, commentId, input.expectedVersionNo);
                const { refusalAtBase } = await classifyStale(
                  tx,
                  scope.cardId,
                  comment.currentVersionNo,
                  observed,
                  [commentElement(commentId)],
                  { onlyComment: commentId, refusedAtBase: () => refuseAtBase(comment, baseBody) },
                );
                if (refusalAtBase !== null) throw refusalAtBase;
                if (
                  comment.deletedAt !== null ||
                  input.expectedVersionNo !== comment.currentVersionNo
                ) {
                  throw new ApiException('STALE_REFRESH');
                }
                const own = refuse(comment);
                if (own !== null) throw own;
              },
              (found) =>
                registerConflict(
                  context,
                  (signals) => {
                    this.commands.signalAfterCommit(context, signals);
                  },
                  {
                    cardId: scope.cardId,
                    boardId: scope.boardId,
                    workspace: scope.workspace,
                    actorUserId: userId,
                    command,
                    body: input,
                    cardVersion: card.version,
                    found,
                    answer: { commentId, versionNo: comment.currentVersionNo },
                    board,
                  },
                ),
            );
            if (refusal !== null) return refusal;
            const at = await clockAfterLocks(tx);
            const { versionNo, versionId } = await write(tx, comment, at);
            changeIds.push(
              await recordCommentChange(tx, {
                cardId: scope.cardId,
                actorUserId: userId,
                changeType: command === 'comment.edit' ? 'COMMENT_EDITED' : 'COMMENT_DELETED',
                commentId,
                commentVersionId: versionId,
                cardVersion: card.version,
                at,
              }),
            );
            this.commands.signalAfterCommit(context, [cardSignal(scope.cardId)]);
            return { status: 'APPLIED', resultRef: { commentId, versionNo } };
          });
          await anchorChanges(
            tx,
            input.operationId,
            changeIds,
            this.config.values.windowAnchorGraceSeconds,
          );
          return outcome;
        },
        { applied: commentCommandResultSchema, recorded: commentDisputeRecordedResultSchema },
      ),
    );
  }

  /**
   * A page of the card's comments in creation order (ERD Q-08), deleted ones included without
   * their text, for a reader of its workspace (FR-10): an unknown card answers 404, a caller who
   * cannot read the workspace the answers of requireWorkspaceMember, a cursor that is not a
   * comment of this card 400. One snapshot and the same number of queries whatever the page holds.
   */
  page(userId: string, cardId: string, query: PageQuery): Promise<Page<CommentItem>> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      await requireWorkspaceMember(tx, (await findCardScope(tx, cardId)).workspace, userId);
      await requireCursor(tx, query, 'comment', cardId);
      // The card's version and last change sequence in the page's snapshot, and the snapshot's
      // transaction time as issue time: a token looks older than the view, never younger.
      const [seen] = await tx.$queryRaw<
        { version: bigint; lastChangeSequence: bigint; issuedAt: Date }[]
      >`
        SELECT c.version, now() AS "issuedAt",
               COALESCE((SELECT max(ch.sequence) FROM card_changes ch WHERE ch.card_id = c.id), 0)
                 AS "lastChangeSequence"
          FROM cards c WHERE c.id = ${cardId}::uuid`;
      if (seen === undefined) throw new Error('The card of a readable page was not read back.');
      // The cursor's own (created_at, id) is read in SQL: a JavaScript Date would drop the
      // microseconds and repeat or skip comments created in the same millisecond.
      const rows = await tx.$queryRaw<CommentRow[]>`
        SELECT c.id, jsonb_build_object('id', u.id, 'name', u.name) AS author,
               c.created_at AS "createdAt", c.current_version_no AS "versionNo",
               v.created_at AS "versionCreatedAt", c.deleted_at AS "deletedAt", v.body
          FROM comments c
          JOIN users u ON u.id = c.author_user_id
          JOIN comment_versions v ON v.comment_id = c.id AND v.version_no = c.current_version_no
         WHERE c.card_id = ${cardId}::uuid
           AND (${query.cursor ?? null}::uuid IS NULL
                OR (c.created_at, c.id) > (SELECT created_at, id FROM comments
                                            WHERE id = ${query.cursor ?? null}::uuid))
         ORDER BY c.created_at, c.id
         LIMIT ${query.limit + 1}`;
      return toPage(
        rows,
        query.limit,
        (row) => row.id,
        (row) =>
          toCommentItem(row, (versionNo) =>
            signContext(this.config.env.emailedTokenKeys, {
              kind: 'COMMENT',
              actorId: userId,
              cardId,
              version: Number(seen.version),
              lastChangeSequence: seen.lastChangeSequence,
              issuedAt: seen.issuedAt,
              commentId: row.id,
              commentVersionNo: versionNo,
            }),
          ),
      );
    });
  }

  /**
   * A page of every version of a comment, deleted or not (FR-23: the edit history stays readable),
   * by version number, for a reader of the card's workspace; the same answers as `page`.
   */
  versions(userId: string, commentId: string, query: PageQuery): Promise<Page<CommentVersionItem>> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      const { workspace } = await findCommentScope(tx, commentId);
      await requireWorkspaceMember(tx, workspace, userId);
      await requireCursor(tx, query, 'version', commentId);
      const rows = await tx.$queryRaw<VersionRow[]>`
        SELECT v.id, v.version_no AS "versionNo", v.body, v.created_at AS "createdAt"
          FROM comment_versions v
         WHERE v.comment_id = ${commentId}::uuid
           AND v.version_no > COALESCE((SELECT version_no FROM comment_versions
                                         WHERE id = ${query.cursor ?? null}::uuid), 0)
         ORDER BY v.version_no
         LIMIT ${query.limit + 1}`;
      return toPage(
        rows,
        query.limit,
        (row) => row.id,
        (row) => ({
          versionNo: row.versionNo,
          body: row.body,
          createdAt: row.createdAt.toISOString(),
        }),
      );
    });
  }
}

/** 409 WORKSPACE_NOT_ACTIVE or BOARD_ARCHIVED: every write, owners included; reads stay allowed. */
function requireWritable(card: DiscussedCard): void {
  if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
  if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
}

async function lockedComment(tx: PolicyDb, commentId: string): Promise<LockedComment> {
  const [row] = await tx.$queryRaw<LockedComment[]>`
    SELECT c.author_user_id AS "authorUserId", c.current_version_no AS "currentVersionNo",
           c.deleted_at AS "deletedAt", v.body
      FROM comments c
      JOIN comment_versions v ON v.comment_id = c.id AND v.version_no = c.current_version_no
     WHERE c.id = ${commentId}::uuid`;
  if (row === undefined) throw new Error('The locked comment was not read back.');
  return row;
}

/** The text of one version of a comment, or undefined when the comment never had it. */
async function versionBody(
  tx: PolicyDb,
  commentId: string,
  versionNo: number,
): Promise<string | undefined> {
  const [row] = await tx.$queryRaw<{ body: string }[]>`
    SELECT body FROM comment_versions
     WHERE comment_id = ${commentId}::uuid AND version_no = ${versionNo}`;
  return row?.body;
}

/** 400 on `query.cursor` unless it names a comment of the card, or a version of the comment. */
async function requireCursor(
  tx: PolicyDb,
  query: PageQuery,
  kind: 'comment' | 'version',
  ownerId: string,
): Promise<void> {
  if (query.cursor === undefined) return;
  const found =
    kind === 'comment'
      ? await tx.$queryRaw<unknown[]>`
          SELECT 1 FROM comments WHERE id = ${query.cursor}::uuid AND card_id = ${ownerId}::uuid`
      : await tx.$queryRaw<unknown[]>`
          SELECT 1 FROM comment_versions
           WHERE id = ${query.cursor}::uuid AND comment_id = ${ownerId}::uuid`;
  if (found.length === 0) {
    throw new RequestValidationException([
      { code: 'VALIDATION_ERROR', field: 'query.cursor', message: 'Unknown cursor' },
    ]);
  }
}

function toCommentItem(row: CommentRow, contextRef: (versionNo: number) => string): CommentItem {
  const edited = row.versionNo > 1;
  return {
    id: row.id,
    author: row.author,
    createdAt: row.createdAt.toISOString(),
    versionNo: row.versionNo,
    contextRef: contextRef(row.versionNo),
    edited,
    editedAt: edited ? row.versionCreatedAt.toISOString() : null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    body: row.deletedAt === null ? row.body : null,
  };
}

interface CommentChange {
  readonly cardId: string;
  readonly actorUserId: string;
  readonly changeType: 'COMMENT_EDITED' | 'COMMENT_DELETED';
  readonly commentId: string;
  /** The version an edit created; null for a delete (ERD §2.3). */
  readonly commentVersionId: string | null;
  /** The card's version, as base and result: a comment change does not advance it (D-22). */
  readonly cardVersion: number;
  readonly at: Prisma.Sql;
}

/**
 * Records a comment change as the card's next change and enqueues its anchor job. The caller holds the card row FOR UPDATE, which makes the next
 * sequence its own. Returns the change ID.
 */
async function recordCommentChange(
  tx: Prisma.TransactionClient,
  change: CommentChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, comment_id,
                              comment_version_id, base_card_version, resulting_card_version,
                              persisted_at, dispute_closes_at, finality, created_at)
    SELECT ${changeId}::uuid, ${change.cardId}::uuid, MAX(sequence) + 1,
           ${change.changeType}::card_change_type, ${change.actorUserId}::uuid,
           ${change.commentId}::uuid, ${change.commentVersionId}::uuid, ${change.cardVersion},
           ${change.cardVersion}, ${change.at}, ${change.at}, 'OPEN', ${change.at}
      FROM card_changes WHERE card_id = ${change.cardId}::uuid`;
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}
