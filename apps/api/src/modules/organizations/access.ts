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
import type { Prisma } from '../../generated/prisma/client';

/** A transaction client or the plain client: the functions only read. */
export type PolicyDb = Pick<Prisma.TransactionClient, '$queryRaw'>;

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
 * owner to keep (FR-06). Call it under the organization row and the affected workspace rows
 * FOR UPDATE, before any write, so the command is rejected as a whole.
 */
export async function refuseLastOwner(
  db: PolicyDb,
  organizationId: string,
  userId: string,
): Promise<void> {
  const orphaned = await db.$queryRaw<{ scope: string }[]>`
    SELECT 'organization' AS scope
      FROM organization_memberships m
     WHERE m.organization_id = ${organizationId}::uuid AND m.user_id = ${userId}::uuid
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
