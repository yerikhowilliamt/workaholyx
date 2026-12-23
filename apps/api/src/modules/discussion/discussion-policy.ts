// Discussion policy (FR-20, FR-22, FR-23, System Design §4.2, §4.8.3): who may comment on a card,
// add a file to it or remove one, the rules a file command must pass, and the lock chain of a
// comment or file command.
// The card, its board and its workspace are read from the stored rows, never from the payload.
// A comment command reads every rule under its locks; an upload attempt reads them without a
// lock, before its body, and finalization checks them all again under the card lock.
import type { CardStatus } from '@workaholyx/contracts';
import type { TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { type CardScope, effectiveMembers, findCardScope, heldRolesOf } from '../cards/card-policy';
import { currentWorkspaceEpisode, type PolicyDb } from '../organizations/access';

/** The card a comment belongs to, its board and its workspace. */
export interface CommentScope extends CardScope {
  readonly commentId: string;
}

/** The comment's card scope, unlocked, only to learn which rows to lock; 404 when unknown. */
export async function findCommentScope(db: PolicyDb, commentId: string): Promise<CommentScope> {
  const [row] = await db.$queryRaw<{ cardId: string }[]>`
    SELECT card_id AS "cardId" FROM comments WHERE id = ${commentId}::uuid`;
  if (row === undefined) throw new ApiException('NOT_FOUND');
  return { ...(await findCardScope(db, row.cardId)), commentId };
}

/** The card a file belongs to, its board and its workspace. */
export interface AttachmentScope extends CardScope {
  readonly attachmentId: string;
}

/** The file's card scope, unlocked, only to learn which rows to lock; 404 when unknown. */
export async function findAttachmentScope(
  db: PolicyDb,
  attachmentId: string,
): Promise<AttachmentScope> {
  const [row] = await db.$queryRaw<{ cardId: string }[]>`
    SELECT card_id AS "cardId" FROM attachments WHERE id = ${attachmentId}::uuid`;
  if (row === undefined) throw new ApiException('NOT_FOUND');
  return { ...(await findCardScope(db, row.cardId)), attachmentId };
}

/** The card's assignments under the comment lock chain, with the state of its board and workspace. */
export interface DiscussedCard {
  readonly version: number;
  readonly assigneeUserId: string;
  readonly reviewerUserId: string | null;
  readonly workspaceStatus: string;
  readonly boardStatus: string;
}

/**
 * The lock chain of System Design §4.8.3 "Comment create" and "Comment edit, delete":
 * organization, workspace and board FOR SHARE (comments are not summary-visible), then the card
 * FOR SHARE for a creation, so new comments do not wait for each other, or FOR UPDATE for an edit
 * or a delete, which takes the card's next change sequence; then the card read under it. 404
 * NOT_FOUND when the card is gone by then. A command that must record a conflict takes the board
 * FOR UPDATE (`boardMode`, "Objection registration"), in a second attempt (case-intake.ts).
 */
export async function lockDiscussedCard(
  { tx, lockRows }: TransactionContext,
  scope: CardScope,
  cardMode: 'SHARE' | 'UPDATE',
  boardMode: 'SHARE' | 'UPDATE' = 'SHARE',
): Promise<DiscussedCard> {
  await lockRows('organization', 'organizations', [scope.workspace.organizationId], 'SHARE');
  await lockRows('workspace', 'workspaces', [scope.workspace.id], 'SHARE');
  await lockRows('board', 'boards', [scope.boardId], boardMode);
  await lockRows('card', 'cards', [scope.cardId], cardMode);
  const [card] = await tx.$queryRaw<DiscussedCard[]>`
    SELECT c.version::integer AS version, c.assignee_user_id AS "assigneeUserId",
           c.reviewer_user_id AS "reviewerUserId", w.status::text AS "workspaceStatus",
           b.status::text AS "boardStatus"
      FROM cards c JOIN boards b ON b.id = c.board_id JOIN workspaces w ON w.id = c.workspace_id
     WHERE c.id = ${scope.cardId}::uuid`;
  if (card === undefined) throw new ApiException('NOT_FOUND');
  return card;
}

/**
 * 403 FORBIDDEN unless the user may comment on the card (FR-23): an effective member of its
 * workspace (both episodes ACTIVE) who is a Workspace Owner, assigned or not, or holds the card's
 * assignee or reviewer assignment. Neither the hold of an invalid assignment nor reviewer
 * eligibility matters (FR-20: comments stay available to authorized participants), and
 * organization ownership grants nothing without a workspace episode (AC-05). A replaced or
 * departed person no longer holds the assignment, so they lose the right (FR-21). Answers
 * `OWNER` for a Workspace Owner, whom the removal rule lets remove any file, else `PARTICIPANT`.
 */
export async function requireCommenter(
  db: PolicyDb,
  workspaceId: string,
  card: DiscussedCard,
  userId: string,
): Promise<'OWNER' | 'PARTICIPANT'> {
  const episode = await currentWorkspaceEpisode(db, workspaceId, userId);
  const effective = episode?.status === 'ACTIVE' && episode.organizationStatus === 'ACTIVE';
  const owner = episode?.role === 'OWNER';
  const participant = owner || card.assigneeUserId === userId || card.reviewerUserId === userId;
  if (!effective || !participant) throw new ApiException('FORBIDDEN');
  return owner ? 'OWNER' : 'PARTICIPANT';
}

/**
 * 403 FORBIDDEN unless the user may remove the file (FR-22): an effective Workspace Owner may
 * remove any file; the card's assignee or reviewer only a file they uploaded (`uploaderUserId`
 * is the actor of the change that added it), and only while they still hold that assignment.
 */
export async function requireRemover(
  db: PolicyDb,
  workspaceId: string,
  card: DiscussedCard,
  uploaderUserId: string,
  userId: string,
): Promise<void> {
  const role = await requireCommenter(db, workspaceId, card, userId);
  if (role !== 'OWNER' && uploaderUserId !== userId) throw new ApiException('FORBIDDEN');
}

/**
 * 403 FORBIDDEN unless the user is the comment's author and may still comment on its card (FR-23:
 * "only while still authorized to comment"). Owners have no right to another author's comment
 * (AC-27).
 */
export async function requireAuthor(
  db: PolicyDb,
  workspaceId: string,
  card: DiscussedCard,
  authorUserId: string,
  userId: string,
): Promise<void> {
  if (authorUserId !== userId) throw new ApiException('FORBIDDEN');
  await requireCommenter(db, workspaceId, card, userId);
}

/** A card as a new file meets it: its discussion state, its status and its active files. */
export interface AttachableCard extends DiscussedCard {
  readonly status: CardStatus;
  readonly reviewRequired: boolean;
  readonly activeAttachments: number;
}

/** The card read without a lock, for the checks an upload attempt makes before its body. */
export async function readAttachableCard(db: PolicyDb, cardId: string): Promise<AttachableCard> {
  const [card] = await db.$queryRaw<AttachableCard[]>`
    SELECT c.version::integer AS version, c.assignee_user_id AS "assigneeUserId",
           c.reviewer_user_id AS "reviewerUserId", c.status::text AS status,
           w.status::text AS "workspaceStatus", w.review_required AS "reviewRequired",
           b.status::text AS "boardStatus",
           (SELECT count(*)::integer FROM attachments a
             WHERE a.card_id = c.id AND a.state = 'ACTIVE') AS "activeAttachments"
      FROM cards c JOIN boards b ON b.id = c.board_id JOIN workspaces w ON w.id = c.workspace_id
     WHERE c.id = ${cardId}::uuid`;
  if (card === undefined) throw new ApiException('NOT_FOUND');
  return card;
}

/** The statuses that take files (FR-22: `TO_DO` and `IN_PROGRESS`). */
const TAKES_FILES: readonly CardStatus[] = ['TO_DO', 'IN_PROGRESS'];

/** Whether a card in `status` takes new files and removals (FR-22, AC-11). */
export const takesFiles = (status: CardStatus): boolean => TAKES_FILES.includes(status);

/**
 * Rules a file command meets after the person's authority (requireCommenter: FR-22 names the
 * same people as FR-23), in this order: an active workspace and board, and no assignment on hold
 * (a file is card data, held as a metadata edit is). They do not depend on what the caller saw,
 * so a command judges them before its observed context. A finalization and a removal check the
 * purge gate (requireNotBeingDeleted) before them; an upload attempt after them and the status.
 */
export async function requireFilesOpen(
  db: PolicyDb,
  workspaceId: string,
  card: AttachableCard,
): Promise<void> {
  if (card.workspaceStatus !== 'ACTIVE') throw new ApiException('WORKSPACE_NOT_ACTIVE');
  if (card.boardStatus !== 'ACTIVE') throw new ApiException('BOARD_ARCHIVED');
  const members = await effectiveMembers(db, workspaceId);
  if (heldRolesOf(members, card.reviewRequired, card).length > 0) {
    throw new ApiException('ASSIGNMENT_ON_HOLD');
  }
}

/** Every rule a file command meets after the person's authority: `requireFilesOpen`, then the status. */
export async function requireAttachable(
  db: PolicyDb,
  workspaceId: string,
  card: AttachableCard,
): Promise<void> {
  await requireFilesOpen(db, workspaceId, card);
  if (!takesFiles(card.status)) throw new ApiException('ATTACHMENTS_LOCKED');
}

/**
 * 409 ATTACHMENT_LIMIT_REACHED when the card already holds the configured maximum of active
 * files. A new file only: it is the card's state now, never stale, and a removal needs no slot.
 */
export function requireFreeSlot(card: AttachableCard, maxActiveFiles: number): void {
  if (card.activeAttachments >= maxActiveFiles) throw new ApiException('ATTACHMENT_LIMIT_REACHED');
}
