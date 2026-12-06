// Discussion policy (FR-20, FR-23, System Design §4.2, §4.8.3): who may comment on a card, and the
// lock chain of a comment command. The card, its board and its workspace are read from the stored
// rows, never from the payload, and every rule is read under the command's locks.
import type { TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { type CardScope, findCardScope } from '../cards/card-policy';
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
 * NOT_FOUND when the card is gone by then.
 */
export async function lockDiscussedCard(
  { tx, lockRows }: TransactionContext,
  scope: CardScope,
  cardMode: 'SHARE' | 'UPDATE',
): Promise<DiscussedCard> {
  await lockRows('organization', 'organizations', [scope.workspace.organizationId], 'SHARE');
  await lockRows('workspace', 'workspaces', [scope.workspace.id], 'SHARE');
  await lockRows('board', 'boards', [scope.boardId], 'SHARE');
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
 * departed person no longer holds the assignment, so they lose the right (FR-21).
 */
export async function requireCommenter(
  db: PolicyDb,
  workspaceId: string,
  card: DiscussedCard,
  userId: string,
): Promise<void> {
  const episode = await currentWorkspaceEpisode(db, workspaceId, userId);
  const effective = episode?.status === 'ACTIVE' && episode.organizationStatus === 'ACTIVE';
  const participant =
    episode?.role === 'OWNER' || card.assigneeUserId === userId || card.reviewerUserId === userId;
  if (!effective || !participant) throw new ApiException('FORBIDDEN');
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
