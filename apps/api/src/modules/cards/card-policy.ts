// Card policy (System Design §4.2): the hierarchy of a card or a board is read from the stored
// rows, never from the payload, and every assignment rule is read under the command's locks.
import type { AssignmentRole, CardStatus } from '@workaholyx/contracts';
import type { TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import type { ReplacementReason } from '../../generated/prisma/client';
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

/** An effective member of a workspace: its episode and its organization episode both ACTIVE. */
export interface EffectiveMember {
  readonly role: 'OWNER' | 'MEMBER';
  readonly reviewerEligible: boolean;
}

/** The effective members of a workspace by user ID: one query, whatever the card count (Q-05). */
export async function effectiveMembers(
  db: PolicyDb,
  workspaceId: string,
): Promise<ReadonlyMap<string, EffectiveMember>> {
  const rows = await db.$queryRaw<(EffectiveMember & { userId: string })[]>`
    SELECT w.user_id AS "userId", w.role::text AS role, w.reviewer_eligible AS "reviewerEligible"
      FROM workspace_memberships w
      JOIN organization_memberships o ON o.id = w.organization_membership_id
     WHERE w.workspace_id = ${workspaceId}::uuid AND w.status = 'ACTIVE' AND o.status = 'ACTIVE'`;
  return new Map(rows.map(({ userId, ...member }) => [userId, member]));
}

/** A card's two assignments. */
export interface Assignment {
  readonly assigneeUserId: string;
  readonly reviewerUserId: string | null;
}

/**
 * The roles whose assignment is invalid (FR-12, FR-17, FR-20): a holder who is not an effective
 * member; a reviewer who is not an eligible reviewer in a review-required workspace; and both
 * roles when one person holds them without the current role OWNER (returning as MEMBER does not
 * restore the owner exception).
 */
export function invalidRoles(
  members: ReadonlyMap<string, EffectiveMember>,
  reviewRequired: boolean,
  { assigneeUserId, reviewerUserId }: Assignment,
): AssignmentRole[] {
  const assignee = members.get(assigneeUserId);
  const reviewer = reviewerUserId === null ? undefined : members.get(reviewerUserId);
  const selfReview = reviewerUserId === assigneeUserId && assignee?.role !== 'OWNER';
  const invalid: AssignmentRole[] = [];
  if (assignee === undefined || selfReview) invalid.push('ASSIGNEE');
  if (
    reviewerUserId !== null &&
    (reviewer === undefined || (reviewRequired && !reviewer.reviewerEligible) || selfReview)
  ) {
    invalid.push('REVIEWER');
  }
  return invalid;
}

/** The statuses no workflow step leaves: their cards do not change when a member leaves (FR-21). */
export const FINISHED: readonly CardStatus[] = ['DONE', 'CANCELLED'];

/**
 * The card's assignments on hold (FR-20): its invalid ones. A reviewer exists only where review
 * is required, since the policy locks at the first card (FR-11). Derived from the memberships on
 * every read, never stored (ERD §2.3), so a returning, unreplaced member resumes with no command
 * (FR-21). A finished card holds nothing.
 */
export function heldRolesOf(
  members: ReadonlyMap<string, EffectiveMember>,
  reviewRequired: boolean,
  card: Assignment & { readonly status: CardStatus },
): AssignmentRole[] {
  if (FINISHED.includes(card.status)) return [];
  return invalidRoles(members, reviewRequired, card);
}

/** 409 ASSIGNMENT_ON_HOLD while any assignment of the locked card is on hold. */
export async function requireNotHeld(
  db: PolicyDb,
  workspaceId: string,
  card: LockedCard,
): Promise<void> {
  const members = await effectiveMembers(db, workspaceId);
  if (heldRolesOf(members, card.reviewRequired, card).length > 0) {
    throw new ApiException('ASSIGNMENT_ON_HOLD');
  }
}

/**
 * Why the user's assignment of `role` is invalid, from the current state (FR-20; the reason is
 * the server's, never the caller's): a DEACTIVATED episode at either level; an effective member
 * who lost reviewer eligibility; otherwise the latest ended episode, LEFT as MEMBER_LEFT and
 * REMOVED or ORGANIZATION_ENDED as MEMBER_REMOVED. A person who lost the owner exception can only
 * have lost it by ending an episode, since demotion is not a feature, so that episode decides.
 */
export async function replacementReason(
  db: PolicyDb,
  workspaceId: string,
  members: ReadonlyMap<string, EffectiveMember>,
  reviewRequired: boolean,
  role: AssignmentRole,
  userId: string,
): Promise<Exclude<ReplacementReason, 'INITIAL'>> {
  const episode = await currentWorkspaceEpisode(db, workspaceId, userId);
  if (episode?.status === 'DEACTIVATED' || episode?.organizationStatus === 'DEACTIVATED') {
    return 'MEMBER_DEACTIVATED';
  }
  const member = members.get(userId);
  if (role === 'REVIEWER' && reviewRequired && member?.reviewerEligible === false) {
    return 'REVIEWER_ELIGIBILITY_REVOKED';
  }
  const [ended] = await db.$queryRaw<{ endReason: string }[]>`
    SELECT end_reason::text AS "endReason" FROM workspace_memberships
     WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid AND status = 'ENDED'
     ORDER BY ended_at DESC, id DESC LIMIT 1`;
  if (ended === undefined) throw new Error('An invalid assignment has no ended episode.');
  return ended.endReason === 'LEFT' ? 'MEMBER_LEFT' : 'MEMBER_REMOVED';
}

/**
 * The assignment rules of card creation (FR-12, FR-14, FR-17): the assignee is an effective
 * member of the workspace (an Organization Owner without a workspace episode is not one); a
 * reviewer is present exactly when review is required, and is valid by invalidRoles. Throws 409
 * ASSIGNMENT_INVALID with the path of the failing field.
 */
export async function requireValidAssignments(
  db: PolicyDb,
  workspaceId: string,
  reviewRequired: boolean,
  assigneeUserId: string,
  reviewerUserId: string | null,
): Promise<void> {
  const members = await effectiveMembers(db, workspaceId);
  if (!members.has(assigneeUserId)) {
    throw new ApiException('ASSIGNMENT_INVALID', 'body.assigneeUserId');
  }
  const invalid = invalidRoles(members, reviewRequired, { assigneeUserId, reviewerUserId });
  if ((reviewerUserId === null) === reviewRequired || invalid.length > 0) {
    throw new ApiException('ASSIGNMENT_INVALID', 'body.reviewerUserId');
  }
}
