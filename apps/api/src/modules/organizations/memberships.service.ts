import { Injectable } from '@nestjs/common';
import type { AdministeredMember, MembershipStatus, Role } from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction, type TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { Prisma } from '../../generated/prisma/client';
import { currentOrganizationEpisode, refuseLastOwner, requireOrganizationOwner } from './access';

// Organization membership administration (PRD FR-05, FR-09; System Design §4.2, §4.8.3). Every
// command locks the organization row FOR UPDATE, reads the actor's authority under it, then locks
// every workspace in which the subject has a current episode FOR UPDATE, in ID order, and only
// then writes membership rows. Every membership write in the organization holds the organization
// row first, so the subject's episodes cannot change while the command runs. Each command logs
// one line with IDs and an outcome code, never a name or an address.

type MembershipEvent =
  'membership.remove' | 'membership.deactivate' | 'membership.reactivate' | 'membership.leave';

type Command = 'remove' | 'deactivate' | 'reactivate';

interface MemberRow {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly role: Role;
  readonly status: MembershipStatus;
  readonly joinedAt: Date;
  readonly deactivatedAt: Date | null;
  readonly endedAt: Date | null;
}

function toMember(row: MemberRow): AdministeredMember {
  return {
    ...row,
    joinedAt: row.joinedAt.toISOString(),
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

@Injectable()
export class MembershipsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: ApiLogger,
  ) {}

  /**
   * Ends another member's episode as REMOVED, and with it every current workspace episode of
   * that member in the organization (AC-25). 409 LAST_OWNER if any affected scope would lose its
   * last effective owner.
   */
  remove(
    actorId: string,
    organizationId: string,
    membershipId: string,
  ): Promise<AdministeredMember> {
    return this.administer('remove', actorId, organizationId, membershipId);
  }

  /** Suspends another member's ACTIVE episode; workspace episodes keep their state (AC-26). */
  deactivate(
    actorId: string,
    organizationId: string,
    membershipId: string,
  ): Promise<AdministeredMember> {
    return this.administer('deactivate', actorId, organizationId, membershipId);
  }

  /**
   * Makes another member's DEACTIVATED episode ACTIVE again, without an invitation (FR-09). The
   * workspace episodes and the invitations invalidated at deactivation stay as they are (AC-26).
   */
  reactivate(
    actorId: string,
    organizationId: string,
    membershipId: string,
  ): Promise<AdministeredMember> {
    return this.administer('reactivate', actorId, organizationId, membershipId);
  }

  /**
   * Ends the caller's own ACTIVE episode as LEFT, with the same cascade as a removal (AC-41).
   * No current episode answers 404; a DEACTIVATED one answers 403, as for every other action
   * of a deactivated member (an owner can remove it instead).
   */
  async leave(userId: string, organizationId: string): Promise<void> {
    let membershipId: string | undefined;
    await this.logged(
      'membership.leave',
      userId,
      organizationId,
      () => membershipId,
      async ({ tx, lockRows }) => {
        await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
        const episode = await currentOrganizationEpisode(tx, organizationId, userId);
        if (episode === null) throw new ApiException('NOT_FOUND');
        membershipId = episode.id;
        if (episode.status !== 'ACTIVE') throw new ApiException('FORBIDDEN');
        await lockWorkspaces(tx, lockRows, organizationId, userId);
        await refuseLastOwner(tx, organizationId, userId);
        await endEpisode(tx, organizationId, episode.id, userId, 'LEFT', userId);
        await invalidateInvitations(tx, organizationId, userId);
      },
    );
  }

  /**
   * One administration command by an active OWNER on another current episode of the
   * organization. Checks, in order: the actor's authority (404, 403); the episode is current and
   * in this organization (404); it is not the actor's own (403: FR-05 speaks of another owner, and leave is the way out); it is not
   * already in the target state (409); then, under the workspace locks, the last owner (409).
   */
  private administer(
    command: Command,
    actorId: string,
    organizationId: string,
    membershipId: string,
  ): Promise<AdministeredMember> {
    return this.logged(
      `membership.${command}`,
      actorId,
      organizationId,
      () => membershipId,
      async ({ tx, lockRows }) => {
        await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
        await requireOrganizationOwner(tx, organizationId, actorId);
        const [subject] = await tx.$queryRaw<{ userId: string; status: MembershipStatus }[]>`
          SELECT user_id AS "userId", status::text AS status FROM organization_memberships
           WHERE id = ${membershipId}::uuid AND organization_id = ${organizationId}::uuid
             AND status <> 'ENDED'`;
        if (subject === undefined) throw new ApiException('NOT_FOUND');
        if (subject.userId === actorId) throw new ApiException('FORBIDDEN');
        const target = command === 'reactivate' ? 'ACTIVE' : 'DEACTIVATED';
        if (command !== 'remove' && subject.status === target) {
          throw new ApiException('MEMBERSHIP_STATE_CONFLICT');
        }
        await lockWorkspaces(tx, lockRows, organizationId, subject.userId);
        if (command === 'reactivate') {
          await tx.$executeRaw`
            UPDATE organization_memberships SET status = 'ACTIVE', deactivated_at = NULL
             WHERE id = ${membershipId}::uuid`;
          await insertEvent(tx, 'organization_membership_id', membershipId, actorId, 'REACTIVATED');
        } else {
          await refuseLastOwner(tx, organizationId, subject.userId);
          if (command === 'remove') {
            await endEpisode(tx, organizationId, membershipId, subject.userId, 'REMOVED', actorId);
          } else {
            await tx.$executeRaw`
              UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
               WHERE id = ${membershipId}::uuid`;
            await insertEvent(
              tx,
              'organization_membership_id',
              membershipId,
              actorId,
              'DEACTIVATED',
            );
          }
          await invalidateInvitations(tx, organizationId, subject.userId);
        }
        const [row] = await tx.$queryRaw<MemberRow[]>`
          SELECT m.id, m.user_id AS "userId", u.name, u.email::text AS email,
                 m.role::text AS role, m.status::text AS status, m.joined_at AS "joinedAt",
                 m.deactivated_at AS "deactivatedAt", m.ended_at AS "endedAt"
            FROM organization_memberships m JOIN users u ON u.id = m.user_id
           WHERE m.id = ${membershipId}::uuid`;
        if (row === undefined) throw new Error('The administered episode was not read back.');
        return toMember(row);
      },
    );
  }

  /** Runs one command in a transaction and logs its outcome: OK, or the error code. */
  private async logged<T>(
    event: MembershipEvent,
    userId: string,
    organizationId: string,
    subject: () => string | undefined,
    work: (context: TransactionContext) => Promise<T>,
  ): Promise<T> {
    let result: T;
    try {
      result = await runInTransaction(this.prisma, work, { label: event });
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.log('warn', event, error.code, userId, organizationId, subject());
      }
      throw error;
    }
    this.log('info', event, 'OK', userId, organizationId, subject());
    return result;
  }

  private log(
    level: 'info' | 'warn',
    event: MembershipEvent,
    outcome: string,
    userId: string,
    organizationId: string,
    membershipId: string | undefined,
  ): void {
    this.logger.write(
      level,
      { event, outcome, userId, organizationId, membershipId },
      'Membership action',
    );
  }
}

/**
 * Locks, FOR UPDATE and in ID order, every workspace in which the user has a current episode in
 * the organization: the scopes a change of the organization episode affects (System Design
 * §4.8.3). Read under the organization row lock, which every membership write takes first.
 */
async function lockWorkspaces(
  tx: Prisma.TransactionClient,
  lockRows: TransactionContext['lockRows'],
  organizationId: string,
  userId: string,
): Promise<void> {
  const rows = await tx.$queryRaw<{ workspaceId: string }[]>`
    SELECT workspace_id AS "workspaceId" FROM workspace_memberships
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
       AND status <> 'ENDED'`;
  await lockRows(
    'workspace',
    'workspaces',
    rows.map((row) => row.workspaceId),
    'UPDATE',
  );
}

/**
 * Ends the organization episode with `reason` and an event of the same name, then every current
 * workspace episode of the user in the organization as ORGANIZATION_ENDED, each with an
 * ENDED_BY_ORGANIZATION event (System Design §4.2: removal and departure end descendant
 * memberships atomically). The actor of every event is `actorId`.
 */
async function endEpisode(
  tx: Prisma.TransactionClient,
  organizationId: string,
  membershipId: string,
  userId: string,
  reason: 'REMOVED' | 'LEFT',
  actorId: string,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE organization_memberships
       SET status = 'ENDED', end_reason = ${reason}::membership_end_reason, ended_at = now()
     WHERE id = ${membershipId}::uuid`;
  await insertEvent(tx, 'organization_membership_id', membershipId, actorId, reason);
  const ended = await tx.$queryRaw<{ id: string }[]>`
    UPDATE workspace_memberships
       SET status = 'ENDED', end_reason = 'ORGANIZATION_ENDED', ended_at = now(),
           updated_at = now()
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
       AND status <> 'ENDED'
    RETURNING id`;
  for (const { id } of ended.sort((a, b) => a.id.localeCompare(b.id))) {
    await insertEvent(tx, 'workspace_membership_id', id, actorId, 'ENDED_BY_ORGANIZATION');
  }
}

async function insertEvent(
  tx: Prisma.TransactionClient,
  episode: 'organization_membership_id' | 'workspace_membership_id',
  episodeId: string,
  actorId: string,
  type: 'DEACTIVATED' | 'REACTIVATED' | 'REMOVED' | 'LEFT' | 'ENDED_BY_ORGANIZATION',
): Promise<void> {
  // The column name comes from the closed union above, never from a request.
  await tx.$executeRaw`
    INSERT INTO membership_events (id, ${Prisma.raw(episode)}, actor_user_id, event_type,
                                   occurred_at)
    VALUES (${uuidv7()}::uuid, ${episodeId}::uuid, ${actorId}::uuid,
            ${type}::membership_event_type, now())`;
}

/**
 * Marks every pending invitation the user issued in the organization, workspace invitations
 * included, INVALIDATED in the same transaction: their inviter's episode is leaving ACTIVE, so
 * none may grant a role any more (FR-02), and an owner who issues a replacement must not get the
 * dead one back (D-19). INVALIDATED is final (ERD §2.8), so a reactivation restores none.
 */
async function invalidateInvitations(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE invitations SET status = 'INVALIDATED', closed_at = now()
     WHERE organization_id = ${organizationId}::uuid AND inviter_user_id = ${userId}::uuid
       AND status = 'PENDING'`;
}
