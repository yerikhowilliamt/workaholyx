// Card policy (System Design §4.2): the hierarchy of a card or a board is read from the stored
// rows, never from the payload, and every assignment rule is read under the command's locks.
import type { CardStatus } from '@workaholyx/contracts';
import type { TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { currentWorkspaceEpisode, type PolicyDb, type WorkspaceRef } from '../organizations/access';

/** A board with its workspace: what a card command locks and checks. */
export interface BoardScope {
  readonly boardId: string;
  readonly workspace: WorkspaceRef;
}

/** The board and its workspace, unlocked, only to learn which rows to lock; 404 when unknown. */
export async function findBoardScope(db: PolicyDb, boardId: string): Promise<BoardScope> {
  const [row] = await db.$queryRaw<(WorkspaceRef & { boardId: string })[]>`
    SELECT b.id AS "boardId", w.id, w.organization_id AS "organizationId", w.name,
           w.status::text AS status
      FROM boards b JOIN workspaces w ON w.id = b.workspace_id
     WHERE b.id = ${boardId}::uuid`;
  if (row === undefined) throw new ApiException('NOT_FOUND');
  const { boardId: id, ...workspace } = row;
  return { boardId: id, workspace };
}

/** A card with its board and workspace. */
export interface CardScope extends BoardScope {
  readonly cardId: string;
}

/** The card, its board and its workspace, unlocked, only to learn which rows to lock; 404 when unknown. */
export async function findCardScope(db: PolicyDb, cardId: string): Promise<CardScope> {
  const [row] = await db.$queryRaw<(WorkspaceRef & { cardId: string; boardId: string })[]>`
    SELECT c.id AS "cardId", c.board_id AS "boardId", w.id, w.organization_id AS "organizationId",
           w.name, w.status::text AS status
      FROM cards c JOIN workspaces w ON w.id = c.workspace_id
     WHERE c.id = ${cardId}::uuid`;
  if (row === undefined) throw new ApiException('NOT_FOUND');
  const { cardId: id, boardId, ...workspace } = row;
  return { cardId: id, boardId, workspace };
}

/** The card's state under its lock chain, with the state of its board and workspace. */
export interface LockedCard {
  readonly status: CardStatus;
  readonly version: number;
  readonly assigneeUserId: string;
  readonly reviewerUserId: string | null;
  readonly columnPosition: number;
  readonly reviewRequired: boolean;
  readonly workspaceStatus: string;
  readonly boardStatus: string;
}

/**
 * The lock chain of a card write (System Design §4.8.3 "Workflow, metadata, assignment, cancel"):
 * organization FOR SHARE, workspace FOR SHARE, board FOR UPDATE (the position and the revision),
 * card FOR UPDATE; then the card read under it. 404 NOT_FOUND when the card is gone by then.
 */
export async function lockCard(
  { tx, lockRows }: TransactionContext,
  scope: CardScope,
): Promise<LockedCard> {
  await lockRows('organization', 'organizations', [scope.workspace.organizationId], 'SHARE');
  await lockRows('workspace', 'workspaces', [scope.workspace.id], 'SHARE');
  await lockRows('board', 'boards', [scope.boardId], 'UPDATE');
  await lockRows('card', 'cards', [scope.cardId], 'UPDATE');
  const [card] = await tx.$queryRaw<LockedCard[]>`
    SELECT c.status::text AS status, c.version::integer AS version,
           c.assignee_user_id AS "assigneeUserId", c.reviewer_user_id AS "reviewerUserId",
           c.column_position AS "columnPosition", w.review_required AS "reviewRequired",
           w.status::text AS "workspaceStatus", b.status::text AS "boardStatus"
      FROM cards c JOIN boards b ON b.id = c.board_id JOIN workspaces w ON w.id = c.workspace_id
     WHERE c.id = ${scope.cardId}::uuid`;
  if (card === undefined) throw new ApiException('NOT_FOUND');
  return card;
}

/**
 * 403 FORBIDDEN unless the user holds the card's `role` and is an effective member of its
 * workspace (both episodes ACTIVE): owners follow the same assignment rule (FR-17), and neither
 * an Organization Owner without a workspace episode nor another workspace's owner may act.
 */
export async function requireAssigned(
  db: PolicyDb,
  workspaceId: string,
  card: LockedCard,
  role: 'ASSIGNEE' | 'REVIEWER',
  userId: string,
): Promise<void> {
  const assigned = role === 'ASSIGNEE' ? card.assigneeUserId : card.reviewerUserId;
  const episode = await currentWorkspaceEpisode(db, workspaceId, userId);
  if (
    assigned !== userId ||
    episode?.status !== 'ACTIVE' ||
    episode.organizationStatus !== 'ACTIVE'
  ) {
    throw new ApiException('FORBIDDEN');
  }
}

interface EffectiveMember {
  readonly userId: string;
  readonly role: 'OWNER' | 'MEMBER';
  readonly reviewerEligible: boolean;
}

/**
 * The assignment rules of card creation (FR-12, FR-14, FR-17): the assignee is an effective
 * member of the workspace (its episode and its organization episode both ACTIVE; an Organization
 * Owner without a workspace episode is not one); a reviewer is present exactly when review is
 * required, and is an effective member who is an eligible reviewer; one person as both is allowed
 * only for a current OWNER. Throws 409 ASSIGNMENT_INVALID with the path of the failing field.
 */
export async function requireValidAssignments(
  db: PolicyDb,
  workspaceId: string,
  reviewRequired: boolean,
  assigneeUserId: string,
  reviewerUserId: string | null,
): Promise<void> {
  const members = await db.$queryRaw<EffectiveMember[]>`
    SELECT w.user_id AS "userId", w.role::text AS role, w.reviewer_eligible AS "reviewerEligible"
      FROM workspace_memberships w
      JOIN organization_memberships o ON o.id = w.organization_membership_id
     WHERE w.workspace_id = ${workspaceId}::uuid
       AND w.user_id = ANY(${[assigneeUserId, reviewerUserId ?? assigneeUserId]}::uuid[])
       AND w.status = 'ACTIVE' AND o.status = 'ACTIVE'`;
  const member = (userId: string) => members.find((row) => row.userId === userId);
  const assignee = member(assigneeUserId);
  if (assignee === undefined) throw new ApiException('ASSIGNMENT_INVALID', 'body.assigneeUserId');
  if (reviewerUserId === null) {
    if (reviewRequired) throw new ApiException('ASSIGNMENT_INVALID', 'body.reviewerUserId');
    return;
  }
  const reviewer = member(reviewerUserId);
  if (
    !reviewRequired ||
    reviewer?.reviewerEligible !== true ||
    (reviewerUserId === assigneeUserId && reviewer.role !== 'OWNER')
  ) {
    throw new ApiException('ASSIGNMENT_INVALID', 'body.reviewerUserId');
  }
}
