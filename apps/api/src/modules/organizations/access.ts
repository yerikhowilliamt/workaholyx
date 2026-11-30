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
