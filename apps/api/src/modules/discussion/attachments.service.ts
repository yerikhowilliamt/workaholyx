import { Injectable } from '@nestjs/common';
import {
  type AttachmentContentType,
  attachmentContentTypeSchema,
  type CardCommandResult,
  type DisputeRecordedResult,
  disputeRecordedResultSchema,
  type FinalizeAttachmentRequest,
  type FinalizeAttachmentResult,
  finalizeAttachmentResultSchema,
  type RemoveAttachmentRequest,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import type { Recorded } from '../../common/http/envelope.interceptor';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { StorageService } from '../../common/storage/storage.service';
import type { Prisma } from '../../generated/prisma/client';
import { anchorChanges, enqueueAnchorJob } from '../cards/card-changes';
import { CardCommandsService, outcomeOf } from '../cards/card-commands.service';
import { findCardScope } from '../cards/card-policy';
import {
  attachmentElement,
  classifyStale,
  invalidatingChange,
  type LaterChange,
  type StaleJudgement,
  statusAtBase,
  statusBefore,
} from '../cards/card-staleness';
import { verifyCardContext } from '../cards/context-ref';
import {
  registerConflict,
  requireAdmitted,
  requireNotBeingDeleted,
  withObjectionChain,
} from '../disputes/case-intake';
import { executeOnce, type Intent, type Outcome, payloadHash } from '../operations/receipts';
import { clockAfterLocks, type PolicyDb, requireWorkspaceMember } from '../organizations/access';
import {
  type AttachableCard,
  findAttachmentScope,
  lockDiscussedCard,
  readAttachableCard,
  requireFilesOpen,
  requireCommenter,
  requireFreeSlot,
  requireRemover,
  takesFiles,
} from './discussion-policy';
import { cardSignal } from '../realtime/realtime-publisher';

// Upload finalization (FR-22, System Design §5.2, §4.8.3), in the command order of
// card-commands.service.ts with one step before it. The file's ID is its upload attempt's, so its
// final key is known before anything is written and a retried copy writes the same key again.
//
// 1. Before the transaction, no lock held while S3 answers: the caller's own attempt is read (404
//    when there is none), and a stored, live attempt of this card is copied to its final key; a
//    failed copy answers STORAGE_UNAVAILABLE with nothing stored; both are logged as a refusal in
//    the transaction is. Any other attempt is not copied and goes on, so a duplicate still gets its
//    stored outcome and a new operation a stored UPLOAD_ATTEMPT_UNUSABLE.
// 2. The lock chain of "Upload finalization": organization, workspace and board FOR SHARE (files
//    are not summary-visible), the card FOR UPDATE; the read check. A command that conflicts with
//    a change that can still be disputed runs again with the board FOR UPDATE, to be recorded as an
//    objection (case-intake.ts, `withObjectionChain`).
// 3. Inside the receipt: the uploader's authority, the workspace, the board, the hold, the
//    observed context, the classification (a version above the card's is STALE_REFRESH; a change of
//    this same file, or the status change that locked the files since the command's base, is a
//    conflict: DISPUTE_RECORDED or STALE_FINAL), the freeze of a card with an open case
//    (CARD_UNDER_CASE), the status, the attempt again, then the free slot, which is never stale.
//    Then the file, the attempt FINALIZED, one ATTACHMENT_ADDED change and `version` + 1;
//    `boardRevision` stays.
// 4. After COMMIT of an applied finalization the temporary object is deleted, best effort. A refusal
//    or a recorded conflict deletes nothing: another finalization of the same attempt may own the
//    copied object, and the recorded proposal may be applied later from the attempt. What is left
//    is orphan cleanup's (System Design §5.2).
//
// Removal (FR-22) takes steps 2 and 3 with the remover's authority in place of the uploader's, the
// file's own removal as the write set and "the file is still active" in place of the attempt and
// the slot. It marks the file REMOVED and names its change; the object is never deleted, because
// a removed file is kept for disputes (System Design §5.4.3) until the cleanup of a later phase.

interface AttemptRow {
  readonly cardId: string;
  readonly tempObjectKey: string;
  readonly declaredFilename: string;
  readonly status: string;
  readonly live: boolean;
}

/** The copied file as the bucket holds it: what the server detected at the upload attempt. */
interface CopiedFile {
  readonly sizeBytes: number;
  readonly contentType: AttachmentContentType;
}

@Injectable()
export class AttachmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly storage: StorageService,
    private readonly commands: CardCommandsService,
  ) {}

  /**
   * Registers the caller's stored upload attempt as an active file of the card, for a person who
   * may upload to it (discussion-policy.ts). Answers 404 for an attempt that is not the caller's,
   * STORAGE_UNAVAILABLE when the copy fails, and the stored outcome for a duplicate.
   */
  async finalize(
    userId: string,
    cardId: string,
    input: FinalizeAttachmentRequest,
  ): Promise<FinalizeAttachmentResult | Recorded<DisputeRecordedResult>> {
    const attachmentId = input.uploadAttemptId;
    const objectKey = `attachments/cards/${cardId}/${attachmentId}`;
    // The log names the file only once the receipt holds one.
    const target: { operationId: string; cardId: string; attachmentId?: string } = {
      operationId: input.operationId,
      cardId,
    };
    const { attempt, copied } = await this.copyOwnAttempt(
      userId,
      cardId,
      attachmentId,
      objectKey,
    ).catch((error: unknown) =>
      this.commands.refuseBefore('attachment.finalize', userId, target, error),
    );

    const intent: Intent = {
      operationId: input.operationId,
      actorUserId: userId,
      commandType: 'attachment.finalize',
      payloadHash: payloadHash('attachment.finalize', { cardId }, input),
      targetType: 'card',
      targetId: cardId,
      cardId,
    };
    const result = await withObjectionChain((board) =>
      this.commands.runRecordableWith(
        'attachment.finalize',
        userId,
        target,
        async (context) => {
          const { tx } = context;
          const scope = await findCardScope(tx, cardId);
          await lockDiscussedCard(context, scope, 'UPDATE', board);
          await requireWorkspaceMember(tx, scope.workspace, userId);
          const card = await readAttachableCard(tx, cardId);
          const changeIds: string[] = [];
          const outcome = await executeOnce(tx, intent, async (): Promise<Outcome> => {
            const refusal = await outcomeOf(
              async () => {
                await requireCommenter(tx, scope.workspace.id, card, userId);
                await requireNotBeingDeleted(tx, cardId);
                await requireFilesOpen(tx, scope.workspace.id, card);
                const observed = await verifyCardContext(tx, this.config, userId, cardId, input);
                const now = await attemptOf(tx, attachmentId, userId);
                const unusable = now === undefined || !usable(now, cardId) || copied === null;
                const maxFiles = this.config.values.attachments.maxActiveFilesPerCard;
                const { refusalAtBase } = await classifyStale(
                  tx,
                  cardId,
                  card.version,
                  observed,
                  [attachmentElement(attachmentId)],
                  filesJudgement(card, (later) => {
                    // A change of this very file (its finalization) is a conflict, not these.
                    if (later.some((change) => change.attachmentId === attachmentId)) return null;
                    if (unusable) return new ApiException('UPLOAD_ATTEMPT_UNUSABLE');
                    return card.activeAttachments >= maxFiles
                      ? new ApiException('ATTACHMENT_LIMIT_REACHED')
                      : null;
                  }),
                );
                await requireAdmitted(tx, cardId);
                if (refusalAtBase !== null) throw refusalAtBase;
                if (!takesFiles(card.status)) throw new ApiException('ATTACHMENTS_LOCKED');
                if (unusable) throw new ApiException('UPLOAD_ATTEMPT_UNUSABLE');
                // The free slot is checked last, after the attempt.
                requireFreeSlot(card, maxFiles);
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
                    command: 'attachment.finalize',
                    body: input,
                    cardVersion: card.version,
                    found,
                    board,
                  },
                ),
            );
            if (refusal !== null) return refusal;
            if (copied === null) throw new Error('A usable attempt was not copied.');

            const at = await clockAfterLocks(tx);
            const version = card.version + 1;
            const changeId = await recordAttachmentChange(tx, {
              changeType: 'ATTACHMENT_ADDED',
              cardId,
              attachmentId,
              actorUserId: userId,
              baseVersion: input.expectedVersion,
              resultingVersion: version,
              at,
            });
            changeIds.push(changeId);
            await tx.$executeRaw`
              INSERT INTO attachments (id, card_id, upload_attempt_id, original_filename,
                                       content_type, size_bytes, object_key, state,
                                       added_change_id, created_at)
              VALUES (${attachmentId}::uuid, ${cardId}::uuid, ${attachmentId}::uuid,
                      ${attempt.declaredFilename}, ${copied.contentType}, ${copied.sizeBytes},
                      ${objectKey}, 'ACTIVE', ${changeId}::uuid, ${at})`;
            await tx.$executeRaw`
              UPDATE upload_attempts SET status = 'FINALIZED' WHERE id = ${attachmentId}::uuid`;
            await tx.$executeRaw`
              UPDATE cards SET version = ${version}, updated_at = ${at}
               WHERE id = ${cardId}::uuid`;
            this.commands.signalAfterCommit(context, [cardSignal(cardId)]);
            return { status: 'APPLIED', resultRef: { cardId, version, attachmentId } };
          });
          if (outcome.status === 'APPLIED') target.attachmentId = attachmentId;
          await anchorChanges(
            tx,
            input.operationId,
            changeIds,
            this.config.values.windowAnchorGraceSeconds,
          );
          return outcome;
        },
        { applied: finalizeAttachmentResultSchema, recorded: disputeRecordedResultSchema },
      ),
    );
    if (copied !== null && 'attachmentId' in result) {
      // Best effort: a failure is logged as storage.failed and leaves an object no row names.
      await this.storage.delete(attempt.tempObjectKey).catch(() => undefined);
    }
    return result;
  }

  /**
   * Removes an active file of the card (FR-22) for an effective Workspace Owner, or for the
   * assignee or reviewer when they uploaded it (discussion-policy.ts). Answers 404 for a file that
   * is not found, and the stored outcome for a duplicate. The file's object stays.
   */
  remove(
    userId: string,
    attachmentId: string,
    input: RemoveAttachmentRequest,
  ): Promise<CardCommandResult | Recorded<DisputeRecordedResult>> {
    // runWith logs once the transaction has ended, so the card, found inside it, reaches the line.
    const target: { operationId: string; attachmentId: string; cardId?: string } = {
      operationId: input.operationId,
      attachmentId,
    };
    return withObjectionChain((board) =>
      this.commands.runRecordable('attachment.remove', userId, target, async (context) => {
        const { tx } = context;
        const scope = await findAttachmentScope(tx, attachmentId);
        const { cardId } = scope;
        target.cardId = cardId;
        await lockDiscussedCard(context, scope, 'UPDATE', board);
        await requireWorkspaceMember(tx, scope.workspace, userId);
        const card = await readAttachableCard(tx, cardId);
        const file = await lockedFile(tx, attachmentId);
        const intent: Intent = {
          operationId: input.operationId,
          actorUserId: userId,
          commandType: 'attachment.remove',
          payloadHash: payloadHash('attachment.remove', { attachmentId }, input),
          targetType: 'attachment',
          targetId: attachmentId,
          cardId,
        };
        const changeIds: string[] = [];
        const outcome = await executeOnce(tx, intent, async (): Promise<Outcome> => {
          const refusal = await outcomeOf(
            async () => {
              await requireRemover(tx, scope.workspace.id, card, file.uploaderUserId, userId);
              await requireNotBeingDeleted(tx, cardId);
              await requireFilesOpen(tx, scope.workspace.id, card);
              const observed = await verifyCardContext(tx, this.config, userId, cardId, input);
              const { refusalAtBase } = await classifyStale(
                tx,
                cardId,
                card.version,
                observed,
                [attachmentElement(attachmentId)],
                filesJudgement(card, inactiveAtBase(file, attachmentId)),
              );
              await requireAdmitted(tx, cardId);
              if (refusalAtBase !== null) throw refusalAtBase;
              if (!takesFiles(card.status)) throw new ApiException('ATTACHMENTS_LOCKED');
              if (file.state !== 'ACTIVE') throw new ApiException('ATTACHMENT_NOT_ACTIVE');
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
                  command: 'attachment.remove',
                  body: { ...input, attachmentId },
                  cardVersion: card.version,
                  found,
                  board,
                },
              ),
          );
          if (refusal !== null) return refusal;

          const at = await clockAfterLocks(tx);
          const version = card.version + 1;
          const changeId = await recordAttachmentChange(tx, {
            changeType: 'ATTACHMENT_REMOVED',
            cardId,
            attachmentId,
            actorUserId: userId,
            baseVersion: input.expectedVersion,
            resultingVersion: version,
            at,
          });
          changeIds.push(changeId);
          await tx.$executeRaw`
            UPDATE attachments SET state = 'REMOVED', removed_change_id = ${changeId}::uuid
             WHERE id = ${attachmentId}::uuid`;
          await tx.$executeRaw`
            UPDATE cards SET version = ${version}, updated_at = ${at} WHERE id = ${cardId}::uuid`;
          this.commands.signalAfterCommit(context, [cardSignal(cardId)]);
          return { status: 'APPLIED', resultRef: { cardId, version } };
        });
        await anchorChanges(
          tx,
          input.operationId,
          changeIds,
          this.config.values.windowAnchorGraceSeconds,
        );
        return outcome;
      }),
    );
  }

  /**
   * Step 1: the caller's own attempt (404 when there is none), copied when it is usable; null when
   * it is not, so the transaction answers it.
   */
  private async copyOwnAttempt(
    userId: string,
    cardId: string,
    attemptId: string,
    objectKey: string,
  ): Promise<{ attempt: AttemptRow; copied: CopiedFile | null }> {
    const attempt = await attemptOf(this.prisma, attemptId, userId);
    if (attempt === undefined) throw new ApiException('NOT_FOUND');
    return {
      attempt,
      copied: usable(attempt, cardId) ? await this.copy(attempt, objectKey) : null,
    };
  }

  /** Copies the temporary object to the file's key and reads back what the bucket holds there. */
  private async copy(attempt: AttemptRow, objectKey: string): Promise<CopiedFile> {
    await this.storage.copy(attempt.tempObjectKey, objectKey);
    const head = await this.storage.head(objectKey);
    return {
      sizeBytes: head.contentLength,
      contentType: attachmentContentTypeSchema.parse(head.contentType),
    };
  }
}

/** The user's own upload attempt, with whether it has not expired yet; another's is not found. */
async function attemptOf(
  db: PolicyDb,
  uploadAttemptId: string,
  userId: string,
): Promise<AttemptRow | undefined> {
  const [row] = await db.$queryRaw<AttemptRow[]>`
    SELECT card_id AS "cardId", temp_object_key AS "tempObjectKey",
           declared_filename AS "declaredFilename", status::text AS status,
           expires_at > clock_timestamp() AS live
      FROM upload_attempts
     WHERE id = ${uploadAttemptId}::uuid AND actor_user_id = ${userId}::uuid`;
  return row;
}

/** A stored attempt of this card that has not expired (FR-22: abandoned attempts expire). */
function usable(attempt: AttemptRow, cardId: string): boolean {
  return attempt.status === 'STORED' && attempt.live && attempt.cardId === cardId;
}

/** The file as the card lock leaves it: its state and the person who uploaded it. */
interface LockedFile {
  readonly state: string;
  readonly uploaderUserId: string;
}

/** The file under the card's row lock, which every command on its files holds; 404 when gone. */
async function lockedFile(tx: Prisma.TransactionClient, attachmentId: string): Promise<LockedFile> {
  const [row] = await tx.$queryRaw<LockedFile[]>`
    SELECT a.state::text AS state, ch.actor_user_id AS "uploaderUserId"
      FROM attachments a JOIN card_changes ch ON ch.id = a.added_change_id
     WHERE a.id = ${attachmentId}::uuid`;
  if (row === undefined) throw new ApiException('NOT_FOUND');
  return row;
}

/**
 * What a file command says about itself to `classifyStale` (System Design §4.8.2 steps 1, 4 and
 * 5): a refusal that holds at its base and still holds now is its own refusal, never a conflict.
 * Files locked at both is ATTACHMENTS_LOCKED; otherwise `own` is the command's rule on the card
 * or the file (a full card, an attempt that cannot be used, a file that is not active), which
 * holds whatever the base was when it still holds now (the cap is step 1, FR-29). Files allowed at its base and locked by a
 * status change since make that change the one it conflicts with. Both read the status the card
 * had at the command's base.
 */
function filesJudgement(
  card: AttachableCard,
  own: (later: readonly LaterChange[]) => ApiException | null,
): StaleJudgement {
  return {
    refusedAtBase: (later) =>
      takesFiles(card.status) || takesFiles(statusAtBase(card.status, later))
        ? own(later)
        : new ApiException('ATTACHMENTS_LOCKED'),
    invalidatedBy: (later) => invalidatingChange(later, card.status, statusBefore, takesFiles),
  };
}

/**
 * The file is not active now and was not at its base: a removal of it is refused on its own. A
 * file added since its base was not active then; one removed since was, so that removal is a
 * conflict with the file's own change, and a file active now is one as well.
 */
function inactiveAtBase(file: LockedFile, attachmentId: string) {
  return (later: readonly LaterChange[]): ApiException | null => {
    if (file.state === 'ACTIVE') return null;
    const mine = later.filter((change) => change.attachmentId === attachmentId);
    const addedSince = mine.some((change) => change.changeType === 'ATTACHMENT_ADDED');
    const removedSince = mine.some((change) => change.changeType === 'ATTACHMENT_REMOVED');
    return addedSince || !removedSince ? new ApiException('ATTACHMENT_NOT_ACTIVE') : null;
  };
}

interface AttachmentChange {
  readonly changeType: 'ATTACHMENT_ADDED' | 'ATTACHMENT_REMOVED';
  readonly cardId: string;
  /** The file the change is about (ERD §2.3 `attachmentId`); its row may be inserted after the change. */
  readonly attachmentId: string;
  readonly actorUserId: string;
  /** The command's `expectedVersion` (ERD §2.3). */
  readonly baseVersion: number;
  /** The card's current version plus one. */
  readonly resultingVersion: number;
  /** The write time, read after the last lock; replaced by the anchor. */
  readonly at: Prisma.Sql;
}

/**
 * Records an attachment change as the card's next change and enqueues its anchor job; the change
 * names its file, and the file row names the change. The caller holds the card row FOR UPDATE. Returns the change ID.
 */
async function recordAttachmentChange(
  tx: Prisma.TransactionClient,
  change: AttachmentChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, attachment_id,
                              base_card_version, resulting_card_version, persisted_at,
                              dispute_closes_at, finality, created_at)
    SELECT ${changeId}::uuid, ${change.cardId}::uuid, MAX(sequence) + 1,
           ${change.changeType}::card_change_type, ${change.actorUserId}::uuid, ${change.attachmentId}::uuid, ${change.baseVersion}, ${change.resultingVersion},
           ${change.at}, ${change.at}, 'OPEN', ${change.at}
      FROM card_changes WHERE card_id = ${change.cardId}::uuid`;
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}
