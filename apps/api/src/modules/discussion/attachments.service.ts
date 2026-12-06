import { Injectable } from '@nestjs/common';
import {
  type AttachmentContentType,
  attachmentContentTypeSchema,
  type CardStatus,
  type FinalizeAttachmentRequest,
  type FinalizeAttachmentResult,
  finalizeAttachmentResultSchema,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { StorageService } from '../../common/storage/storage.service';
import type { Prisma } from '../../generated/prisma/client';
import { anchorChanges, enqueueAnchorJob } from '../cards/card-changes';
import { CardCommandsService, refusalOf } from '../cards/card-commands.service';
import { findCardScope } from '../cards/card-policy';
import { attachmentElement, refuseStale, statusAtBase } from '../cards/card-staleness';
import { executeOnce, type Intent, type Outcome, payloadHash } from '../operations/receipts';
import { clockAfterLocks, type PolicyDb, requireWorkspaceMember } from '../organizations/access';
import {
  lockDiscussedCard,
  readAttachableCard,
  requireAttachable,
  requireCommenter,
} from './discussion-policy';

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
//    are not summary-visible), the card FOR UPDATE; the read check.
// 3. Inside the receipt: the uploader's authority, the workspace, the board, the hold, a version
//    above the card's, the status (STALE_REFRESH when files were allowed at the command's base),
//    the stale rule (only a change of this same file overlaps), the attempt again, then the free
//    slot, which is never stale. Then the file, the attempt FINALIZED, one
//    ATTACHMENT_ADDED change and `version` + 1; `boardRevision` stays.
// 4. After COMMIT the temporary object is deleted, best effort. A refusal deletes nothing: another
//    finalization of the same attempt may own the copied object. What is left is orphan cleanup's
//    (System Design §5.2).

/** The statuses that take files (FR-22). */
const OPEN: readonly CardStatus[] = ['TO_DO', 'IN_PROGRESS'];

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
  ): Promise<FinalizeAttachmentResult> {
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
    const result = await this.commands.runWith(
      'attachment.finalize',
      userId,
      target,
      async (context) => {
        const { tx } = context;
        const scope = await findCardScope(tx, cardId);
        await lockDiscussedCard(context, scope, 'UPDATE');
        await requireWorkspaceMember(tx, scope.workspace, userId);
        const card = await readAttachableCard(tx, cardId);
        const changeIds: string[] = [];
        const outcome = await executeOnce(tx, intent, async (): Promise<Outcome> => {
          const stale = () =>
            refuseStale(tx, cardId, card.version, input.expectedVersion, [
              attachmentElement(attachmentId),
            ]);
          const refusal = await refusalOf(async () => {
            await requireCommenter(tx, scope.workspace.id, card, userId);
            // The free slot is checked last, after the attempt.
            await requireAttachable(tx, scope.workspace.id, card, Number.POSITIVE_INFINITY).catch(
              async (error: unknown) => {
                if (!(error instanceof ApiException) || error.code !== 'ATTACHMENTS_LOCKED') {
                  throw error;
                }
                // The status at the base, before the stale rule: no write set, so only a version
                // above the card's refuses here.
                const later = await refuseStale(
                  tx,
                  cardId,
                  card.version,
                  input.expectedVersion,
                  [],
                );
                const openAtBase = OPEN.includes(statusAtBase(card.status, later));
                throw new ApiException(openAtBase ? 'STALE_REFRESH' : 'ATTACHMENTS_LOCKED');
              },
            );
            await stale();
            const now = await attemptOf(tx, attachmentId, userId);
            if (now === undefined || !usable(now, cardId) || copied === null) {
              throw new ApiException('UPLOAD_ATTEMPT_UNUSABLE');
            }
            const { maxActiveFilesPerCard } = this.config.values.attachments;
            if (card.activeAttachments >= maxActiveFilesPerCard) {
              throw new ApiException('ATTACHMENT_LIMIT_REACHED');
            }
          });
          if (refusal !== null) return refusal;
          if (copied === null) throw new Error('A usable attempt was not copied.');

          const at = await clockAfterLocks(tx);
          const version = card.version + 1;
          const changeId = await recordAddedChange(tx, {
            cardId,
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
            UPDATE cards SET version = ${version}, updated_at = ${at} WHERE id = ${cardId}::uuid`;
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
      finalizeAttachmentResultSchema,
    );
    if (copied !== null) {
      // Best effort: a failure is logged as storage.failed and leaves an object no row names.
      await this.storage.delete(attempt.tempObjectKey).catch(() => undefined);
    }
    return result;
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

interface AddedChange {
  readonly cardId: string;
  readonly actorUserId: string;
  /** The command's `expectedVersion` (ERD §2.3). */
  readonly baseVersion: number;
  /** The card's current version plus one. */
  readonly resultingVersion: number;
  /** The write time, read after the last lock; replaced by the anchor. */
  readonly at: Prisma.Sql;
}

/**
 * Records an ATTACHMENT_ADDED change as the card's next change and enqueues its anchor job; the
 * file row names the change. The caller holds the card row FOR UPDATE. Returns the change ID.
 */
async function recordAddedChange(
  tx: Prisma.TransactionClient,
  change: AddedChange,
): Promise<string> {
  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id,
                              base_card_version, resulting_card_version, persisted_at,
                              dispute_closes_at, finality, created_at)
    SELECT ${changeId}::uuid, ${change.cardId}::uuid, MAX(sequence) + 1, 'ATTACHMENT_ADDED',
           ${change.actorUserId}::uuid, ${change.baseVersion}, ${change.resultingVersion},
           ${change.at}, ${change.at}, 'OPEN', ${change.at}
      FROM card_changes WHERE card_id = ${change.cardId}::uuid`;
  await enqueueAnchorJob(tx, changeId, change.cardId);
  return changeId;
}
