// Card policy (System Design §4.2): the hierarchy of a card or a board is read from the stored
// rows, never from the payload, and every assignment rule is read under the command's locks.
import { ApiException } from '../../common/http/exception.filter';
import type { PolicyDb, WorkspaceRef } from '../organizations/access';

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
