// Organization access policy (System Design §4.2: reusable policy functions over fresh database
// context). Authority is read from the membership rows, never from the session. A write passes
// its transaction client after taking the organization row lock, so the answer holds until
// COMMIT; a read passes the plain client and takes no lock.
//
//   await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
//   await requireOrganizationOwner(tx, organizationId, userId);
//
// Wrong actor: no current episode answers 404, so a stranger learns nothing about the
// organization; a DEACTIVATED episode, or a role that is not enough, answers 403, so a member
// learns why the action is refused.
import type { Role } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import { Prisma } from '../../generated/prisma/client';

/** A transaction client or the plain client: the functions only read. */
export type PolicyDb = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * The time of a write, as SQL to write it with: `clock_timestamp()` read once, after the
 * transaction's last lock. Never `now()` there: it is the transaction start, earlier than a lock
 * wait, so a write that waited would be stamped before the change it waited for (ADR-0005
 * rejects it for the same reason). Every timestamp of the write, `created_at` included, takes
 * this one value. The text form keeps the microseconds a JavaScript Date would drop.
 *
 *   const at = await clockAfterLocks(tx);
 *   await tx.$executeRaw`UPDATE invitations SET closed_at = ${at} WHERE id = ${id}::uuid`;
 */
export async function clockAfterLocks(tx: PolicyDb): Promise<Prisma.Sql> {
  const [row] = await tx.$queryRaw<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
  if (row === undefined) throw new Error('clock_timestamp() returned no row.');
  return Prisma.sql`${row.at}::timestamptz`;
}

/** A current (not ENDED) organization membership episode. */
export interface OrganizationEpisode {
  readonly id: string;
  readonly role: Role;
  readonly status: 'ACTIVE' | 'DEACTIVATED';
  readonly joinedAt: Date;
  readonly deactivatedAt: Date | null;
}

/** An episode the caller may act through. */
export interface ActiveOrganizationEpisode extends OrganizationEpisode {
  readonly status: 'ACTIVE';
}

/**
 * The user's current episode in the organization, or null when there is none (never a member,
 * ended, or the organization does not exist). At most one exists (ERD §5.2, partial unique).
 */
export async function currentOrganizationEpisode(
  db: PolicyDb,
  organizationId: string,
  userId: string,
): Promise<OrganizationEpisode | null> {
  const rows = await db.$queryRaw<OrganizationEpisode[]>`
    SELECT id, role::text AS role, status::text AS status, joined_at AS "joinedAt",
           deactivated_at AS "deactivatedAt"
      FROM organization_memberships
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
       AND status <> 'ENDED'`;
  return rows[0] ?? null;
}

/** The user's ACTIVE episode; 404 NOT_FOUND without a current one, 403 FORBIDDEN when DEACTIVATED. */
export async function requireOrganizationMember(
  db: PolicyDb,
  organizationId: string,
  userId: string,
): Promise<ActiveOrganizationEpisode> {
  const episode = await currentOrganizationEpisode(db, organizationId, userId);
  if (episode === null) throw new ApiException('NOT_FOUND');
  if (episode.status !== 'ACTIVE') throw new ApiException('FORBIDDEN');
  return { ...episode, status: 'ACTIVE' };
}

/** As requireOrganizationMember, and 403 FORBIDDEN unless the role is OWNER. */
export async function requireOrganizationOwner(
  db: PolicyDb,
  organizationId: string,
  userId: string,
): Promise<ActiveOrganizationEpisode> {
  const episode = await requireOrganizationMember(db, organizationId, userId);
  if (episode.role !== 'OWNER') throw new ApiException('FORBIDDEN');
  return episode;
}

/** Whether the user holds an ACTIVE OWNER episode in the organization (an Organization Owner). */
export async function isActiveOrganizationOwner(
  db: PolicyDb,
  organizationId: string,
  userId: string,
): Promise<boolean> {
  const episode = await currentOrganizationEpisode(db, organizationId, userId);
  return episode?.status === 'ACTIVE' && episode.role === 'OWNER';
}

/**
 * 409 LAST_OWNER when taking the user's organization episode out of ACTIVE would leave the
 * organization, or an ACTIVE workspace in which the user is an effective owner, without another
 * effective active owner (FR-05, FR-08, AC-03; ERD §5.3). Effective means the workspace episode
 * and its organization episode are both ACTIVE; an Organization Owner without an OWNER episode in
 * the workspace does not count for it (FR-08: the rule binds Organization Owners too), and
 * neither do pending invitations or DEACTIVATED owners. A PENDING_ACTIVATION workspace has no
 * owner to keep (FR-06). With `workspaceId`, only the user's workspace episode in that workspace
 * is leaving ACTIVE: that workspace alone is checked, and the organization is not. Call it under
 * the organization row and the affected workspace rows FOR UPDATE, before any write, so the
 * command is rejected as a whole.
 */
export async function refuseLastOwner(
  db: PolicyDb,
  organizationId: string,
  userId: string,
  workspaceId: string | null = null,
): Promise<void> {
  const orphaned = await db.$queryRaw<{ scope: string }[]>`
    SELECT 'organization' AS scope
      FROM organization_memberships m
     WHERE ${workspaceId}::uuid IS NULL
       AND m.organization_id = ${organizationId}::uuid AND m.user_id = ${userId}::uuid
       AND m.status = 'ACTIVE' AND m.role = 'OWNER'
       AND NOT EXISTS (
         SELECT 1 FROM organization_memberships o
          WHERE o.organization_id = m.organization_id AND o.user_id <> m.user_id
            AND o.status = 'ACTIVE' AND o.role = 'OWNER')
    UNION ALL
    SELECT 'workspace' AS scope
      FROM workspace_memberships w
      JOIN organization_memberships om ON om.id = w.organization_membership_id
      JOIN workspaces s ON s.id = w.workspace_id
     WHERE w.organization_id = ${organizationId}::uuid AND w.user_id = ${userId}::uuid
       AND (${workspaceId}::uuid IS NULL OR w.workspace_id = ${workspaceId}::uuid)
       AND w.status = 'ACTIVE' AND w.role = 'OWNER' AND om.status = 'ACTIVE'
       AND s.status = 'ACTIVE'
       AND NOT EXISTS (
         SELECT 1 FROM workspace_memberships x
           JOIN organization_memberships xo ON xo.id = x.organization_membership_id
          WHERE x.workspace_id = w.workspace_id AND x.user_id <> w.user_id
            AND x.status = 'ACTIVE' AND x.role = 'OWNER' AND xo.status = 'ACTIVE')
     LIMIT 1`;
  if (orphaned.length > 0) throw new ApiException('LAST_OWNER');
}

// Workspace scope (FR-07, FR-09, FR-10). A workspace role is effective only while the workspace
// episode and its organization episode are both ACTIVE (ERD WorkspaceMembership). An active
// Organization Owner holds the workspace's administration without a workspace episode, whatever
// episode of their own the workspace holds. Wrong actor: no current organization episode, or no
// current workspace episode without that grant, answers 404, so the workspace's existence is not
// shown outside it; a DEACTIVATED episode at either level, or a role that is not enough, answers
// 403.

/** A workspace and the organization it belongs to; `organizationId` never changes. */
export interface WorkspaceRef {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly status: 'PENDING_ACTIVATION' | 'ACTIVE';
}

/** The workspace, or null when there is none. Unlocked: only to learn which rows to lock. */
export async function findWorkspace(
  db: PolicyDb,
  workspaceId: string,
): Promise<WorkspaceRef | null> {
  const rows = await db.$queryRaw<WorkspaceRef[]>`
    SELECT id, organization_id AS "organizationId", name, status::text AS status
      FROM workspaces WHERE id = ${workspaceId}::uuid`;
  return rows[0] ?? null;
}

/** A current (not ENDED) workspace episode with the status of its organization episode. */
export interface WorkspaceEpisode {
  readonly id: string;
  readonly role: Role;
  readonly status: 'ACTIVE' | 'DEACTIVATED';
  readonly organizationStatus: 'ACTIVE' | 'DEACTIVATED';
}

/** The user's current episode in the workspace, or null (at most one: ERD §5.2). */
export async function currentWorkspaceEpisode(
  db: PolicyDb,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceEpisode | null> {
  const rows = await db.$queryRaw<WorkspaceEpisode[]>`
    SELECT w.id, w.role::text AS role, w.status::text AS status,
           o.status::text AS "organizationStatus"
      FROM workspace_memberships w
      JOIN organization_memberships o ON o.id = w.organization_membership_id
     WHERE w.workspace_id = ${workspaceId}::uuid AND w.user_id = ${userId}::uuid
       AND w.status <> 'ENDED'`;
  return rows[0] ?? null;
}

/**
 * Whether the user may administer the workspace's invitations and memberships now: an active
 * Organization Owner, or an effective Workspace Owner of this workspace (FR-07, FR-09). Used at
 * acceptance to check the inviter's authority again (FR-02).
 */
export async function canAdministerWorkspace(
  db: PolicyDb,
  workspace: WorkspaceRef,
  userId: string,
): Promise<boolean> {
  if (await isActiveOrganizationOwner(db, workspace.organizationId, userId)) return true;
  const episode = await currentWorkspaceEpisode(db, workspace.id, userId);
  return (
    episode?.role === 'OWNER' &&
    episode.status === 'ACTIVE' &&
    episode.organizationStatus === 'ACTIVE'
  );
}

/**
 * As canAdministerWorkspace, with the wrong-actor answers: 404 NOT_FOUND without a current
 * organization episode, or without a current workspace episode and no Organization Owner grant;
 * 403 FORBIDDEN for a DEACTIVATED episode at either level or a MEMBER role.
 */
export function requireWorkspaceAdministrator(
  db: PolicyDb,
  workspace: WorkspaceRef,
  userId: string,
): Promise<void> {
  return requireWorkspaceRole(db, workspace, userId, 'OWNER');
}

/**
 * Whether the user may read the workspace (FR-10): an effective member of any role, or an active
 * Organization Owner without joining it. The wrong-actor answers of requireWorkspaceAdministrator.
 */
export function requireWorkspaceMember(
  db: PolicyDb,
  workspace: WorkspaceRef,
  userId: string,
): Promise<void> {
  return requireWorkspaceRole(db, workspace, userId, 'MEMBER');
}

/**
 * Whether the user may change the workspace itself (FR-11, FR-38, FR-41): an effective Workspace
 * Owner only. Organization ownership grants no such write (AC-36): an active Organization Owner
 * without a workspace episode gets 403 FORBIDDEN, and one with an episode is judged by that
 * episode. Otherwise the wrong-actor answers of requireWorkspaceAdministrator. A pending workspace
 * has no episode yet, so its Organization Owner gets 403 and anyone else 404.
 */
export async function requireWorkspaceOwner(
  db: PolicyDb,
  workspace: WorkspaceRef,
  userId: string,
): Promise<void> {
  const organizationEpisode = await currentOrganizationEpisode(
    db,
    workspace.organizationId,
    userId,
  );
  if (organizationEpisode === null) throw new ApiException('NOT_FOUND');
  const episode = await currentWorkspaceEpisode(db, workspace.id, userId);
  if (episode === null) {
    const organizationOwner =
      organizationEpisode.status === 'ACTIVE' && organizationEpisode.role === 'OWNER';
    throw new ApiException(organizationOwner ? 'FORBIDDEN' : 'NOT_FOUND');
  }
  if (
    episode.status !== 'ACTIVE' ||
    episode.organizationStatus !== 'ACTIVE' ||
    episode.role !== 'OWNER'
  ) {
    throw new ApiException('FORBIDDEN');
  }
}

async function requireWorkspaceRole(
  db: PolicyDb,
  workspace: WorkspaceRef,
  userId: string,
  least: Role,
): Promise<void> {
  const organizationEpisode = await currentOrganizationEpisode(
    db,
    workspace.organizationId,
    userId,
  );
  if (organizationEpisode === null) throw new ApiException('NOT_FOUND');
  if (organizationEpisode.status === 'ACTIVE' && organizationEpisode.role === 'OWNER') return;
  const episode = await currentWorkspaceEpisode(db, workspace.id, userId);
  if (episode === null) throw new ApiException('NOT_FOUND');
  if (episode.status !== 'ACTIVE' || episode.organizationStatus !== 'ACTIVE') {
    throw new ApiException('FORBIDDEN');
  }
  if (least === 'OWNER' && episode.role !== 'OWNER') throw new ApiException('FORBIDDEN');
}

/**
 * The workspace read rule of requireWorkspaceMember as one SQL condition, for a query that must
 * filter rows by it instead of refusing the caller: true when the user is an active Organization
 * Owner of the workspace's organization, or holds an ACTIVE workspace episode whose organization
 * episode is ACTIVE too. The two columns are the workspace's ID and its organization's ID in the
 * caller's query. Two codings of one rule: a change to requireWorkspaceRole must change this too;
 * the inbox's matrix test compares them for every caller state (FR-10, FR-25).
 *
 *   WHERE ${workspaceReadableBy(Prisma.sql`w.id`, Prisma.sql`w.organization_id`, userId)}
 */
export function workspaceReadableBy(
  workspaceId: Prisma.Sql,
  organizationId: Prisma.Sql,
  userId: string,
): Prisma.Sql {
  return Prisma.sql`(
    EXISTS (SELECT 1 FROM organization_memberships ao
             WHERE ao.organization_id = ${organizationId} AND ao.user_id = ${userId}::uuid
               AND ao.status = 'ACTIVE' AND ao.role = 'OWNER')
    OR EXISTS (SELECT 1 FROM workspace_memberships wm
                 JOIN organization_memberships om ON om.id = wm.organization_membership_id
                WHERE wm.workspace_id = ${workspaceId} AND wm.user_id = ${userId}::uuid
                  AND wm.status = 'ACTIVE' AND om.status = 'ACTIVE'))`;
}

/**
 * 403 READMISSION_NOT_ALLOWED when the recipient has no current organization episode, their
 * latest ended one (ERD Q-18) ended as REMOVED, and the inviter is not an active Organization
 * Owner (D-24, ERD §5.3). Checked at workspace invitation issue, resend and acceptance under the
 * organization row lock. A recipient without an account (`recipientUserId` null), who left, or
 * who was never a member passes.
 */
export async function refuseReadmission(
  db: PolicyDb,
  organizationId: string,
  recipientUserId: string | null,
  inviterUserId: string,
): Promise<void> {
  if (recipientUserId === null) return;
  if (await currentOrganizationEpisode(db, organizationId, recipientUserId)) return;
  const [latest] = await db.$queryRaw<{ endReason: string }[]>`
    SELECT end_reason::text AS "endReason" FROM organization_memberships
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${recipientUserId}::uuid
       AND status = 'ENDED'
     ORDER BY ended_at DESC, id DESC
     LIMIT 1`;
  if (latest?.endReason !== 'REMOVED') return;
  if (await isActiveOrganizationOwner(db, organizationId, inviterUserId)) return;
  throw new ApiException('READMISSION_NOT_ALLOWED');
}
