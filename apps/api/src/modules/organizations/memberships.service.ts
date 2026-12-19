import { Injectable } from '@nestjs/common';
import type {
  AdministeredMember,
  AdministeredWorkspaceMember,
  CurrentMembershipStatus,
  MembershipStatus,
  PageQuery,
  Role,
  WorkspaceMember,
} from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction, type TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { SecurityJournal, type SecurityEvent } from '../../common/storage/security-journal';
import { Prisma } from '../../generated/prisma/client';
import { releaseHandlers, type ReleaseReason } from '../disputes/handler-release';
import { RealtimePublisher, scopeSignal } from '../realtime/realtime-publisher';
import { RealtimeRevocation } from '../realtime/revocation';
import {
  clockAfterLocks,
  currentOrganizationEpisode,
  currentWorkspaceEpisode,
  findWorkspace,
  isActiveOrganizationOwner,
  refuseLastOwner,
  requireOrganizationOwner,
  requireWorkspaceAdministrator,
  requireWorkspaceMember,
  type WorkspaceRef,
} from './access';
import { afterCursor, type CursorList, type Page, toPage } from './organizations.service';

// Organization membership administration (PRD FR-05, FR-09; System Design §4.2, §4.8.3). Every
// command locks the organization row FOR UPDATE, reads the actor's authority under it, then locks
// every workspace in which the subject has a current episode FOR UPDATE, in ID order, and only
// then writes membership rows. Every membership write in the organization holds the organization
// row first, so the subject's episodes cannot change while the command runs. Each command logs
// one line with IDs and an outcome code, never a name or an address.
//
// At workspace scope (FR-08, FR-09) a command locks the organization row, then the workspace row,
// then the workspace episode, all FOR UPDATE, and never touches the organization episode.

type MembershipEvent =
  'membership.remove' | 'membership.deactivate' | 'membership.reactivate' | 'membership.leave';

type Command = 'remove' | 'deactivate' | 'reactivate';

/** The reason a handler is released with, for the two commands that end or suspend an episode. */
const RELEASE_REASON: Record<Exclude<Command, 'reactivate'>, ReleaseReason> = {
  remove: 'HANDLER_REMOVED',
  deactivate: 'HANDLER_DEACTIVATED',
};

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

/** A workspace episode as the member list and the commands on it answer it. */
export interface WorkspaceMemberRow {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly role: Role;
  readonly status: MembershipStatus;
  readonly organizationStatus: CurrentMembershipStatus;
  readonly reviewerEligible: boolean;
  readonly joinedAt: Date;
  readonly deactivatedAt: Date | null;
  readonly endedAt: Date | null;
}

export const WORKSPACE_MEMBER_COLUMNS = Prisma.sql`
  m.id, m.user_id AS "userId", u.name, m.role::text AS role, m.status::text AS status,
  o.status::text AS "organizationStatus", m.reviewer_eligible AS "reviewerEligible",
  m.joined_at AS "joinedAt",
  m.deactivated_at AS "deactivatedAt", m.ended_at AS "endedAt"`;

export const WORKSPACE_MEMBER_JOINS = Prisma.sql`
  JOIN organization_memberships o ON o.id = m.organization_membership_id
  JOIN users u ON u.id = m.user_id`;

function toAdministeredWorkspaceMember(row: WorkspaceMemberRow): AdministeredWorkspaceMember {
  return {
    ...row,
    joinedAt: row.joinedAt.toISOString(),
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
  };
}

/** A row of a current episode, as the member list answers it. */
export function toWorkspaceMember(row: WorkspaceMemberRow): WorkspaceMember {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    role: row.role,
    // Callers read current episodes only.
    status: row.status as CurrentMembershipStatus,
    organizationStatus: row.organizationStatus,
    reviewerEligible: row.reviewerEligible,
    joinedAt: row.joinedAt.toISOString(),
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
  };
}

const WORKSPACE_MEMBERSHIPS: CursorList = {
  table: 'workspace_memberships',
  alias: 'm',
  time: 'joined_at',
};

/** What a command's log line names: the organization is known once the workspace is found. */
interface LogTarget {
  organizationId?: string;
  workspaceId?: string;
  membershipId?: string;
}

@Injectable()
export class MembershipsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: ApiLogger,
    private readonly publisher: RealtimePublisher,
    private readonly revocation: RealtimeRevocation,
    private readonly journal: SecurityJournal,
  ) {}

  /** After COMMIT, after the signals: one security journal entry per episode ended or suspended. */
  private journalAfterCommit(
    { afterCommit }: TransactionContext,
    events: readonly SecurityEvent[],
  ): void {
    afterCommit(() => this.journal.record(events));
  }

  /**
   * After COMMIT: the person's sockets leave the rooms they may no longer read, then the scopes
   * that changed are signalled, so the person is not told of their own removal in this process
   * (with Redis another process can deliver the signal before it has rechecked, within the 30 s
   * residual of System Design §4.8.3). A change at organization scope signals the organization
   * and each workspace of the person's episodes.
   */
  private signalMembership(
    { afterCommit }: TransactionContext,
    userId: string,
    scopes: { organizationId?: string; workspaceIds: readonly string[] },
  ): void {
    const signals = [
      ...(scopes.organizationId === undefined
        ? []
        : [scopeSignal('organization', scopes.organizationId)]),
      ...scopes.workspaceIds.map((id) => scopeSignal('workspace', id)),
    ];
    afterCommit(async () => {
      await this.revocation.revoke(userId);
      this.publisher.publish(signals);
    });
  }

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
    const target: LogTarget = { organizationId };
    await this.logged('membership.leave', userId, target, async (context) => {
      const { tx, lockRows } = context;
      await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
      const episode = await currentOrganizationEpisode(tx, organizationId, userId);
      if (episode === null) throw new ApiException('NOT_FOUND');
      target.membershipId = episode.id;
      if (episode.status !== 'ACTIVE') throw new ApiException('FORBIDDEN');
      const workspaceIds = await lockWorkspaces(tx, lockRows, organizationId, userId);
      const at = await clockAfterLocks(tx);
      await refuseLastOwner(tx, organizationId, userId);
      const cascaded = await endEpisode(tx, organizationId, episode.id, userId, 'LEFT', userId, at);
      await invalidateInvitations(tx, organizationId, userId, at);
      await releaseHandlers(context, { organizationId, userId, reason: 'HANDLER_LEFT', at });
      this.signalMembership(context, userId, { organizationId, workspaceIds });
      this.journalAfterCommit(context, endedEvents(userId, organizationId, episode.id, cascaded));
    });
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
      { organizationId, membershipId },
      async (context) => {
        const { tx, lockRows } = context;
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
        const workspaceIds = await lockWorkspaces(tx, lockRows, organizationId, subject.userId);
        const at = await clockAfterLocks(tx);
        let events: SecurityEvent[] = [];
        if (command === 'reactivate') {
          await tx.$executeRaw`
            UPDATE organization_memberships SET status = 'ACTIVE', deactivated_at = NULL
             WHERE id = ${membershipId}::uuid`;
          await insertEvent(
            tx,
            'organization_membership_id',
            membershipId,
            actorId,
            'REACTIVATED',
            at,
          );
        } else {
          await refuseLastOwner(tx, organizationId, subject.userId);
          if (command === 'remove') {
            const cascaded = await endEpisode(
              tx,
              organizationId,
              membershipId,
              subject.userId,
              'REMOVED',
              actorId,
              at,
            );
            events = endedEvents(subject.userId, organizationId, membershipId, cascaded);
          } else {
            await tx.$executeRaw`
              UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = ${at}
               WHERE id = ${membershipId}::uuid`;
            await insertEvent(
              tx,
              'organization_membership_id',
              membershipId,
              actorId,
              'DEACTIVATED',
              at,
            );
            // The workspace episodes keep their state (AC-26): one event.
            events = [
              {
                type: 'MEMBERSHIP_DEACTIVATED',
                userId: subject.userId,
                organizationId,
                membershipId,
              },
            ];
          }
          await invalidateInvitations(tx, organizationId, subject.userId, at);
          await releaseHandlers(context, {
            organizationId,
            userId: subject.userId,
            reason: RELEASE_REASON[command],
            at,
          });
        }
        const [row] = await tx.$queryRaw<MemberRow[]>`
          SELECT m.id, m.user_id AS "userId", u.name, u.email::text AS email,
                 m.role::text AS role, m.status::text AS status, m.joined_at AS "joinedAt",
                 m.deactivated_at AS "deactivatedAt", m.ended_at AS "endedAt"
            FROM organization_memberships m JOIN users u ON u.id = m.user_id
           WHERE m.id = ${membershipId}::uuid`;
        if (row === undefined) throw new Error('The administered episode was not read back.');
        this.signalMembership(context, subject.userId, { organizationId, workspaceIds });
        if (events.length > 0) this.journalAfterCommit(context, events);
        return toMember(row);
      },
    );
  }

  /** A page of the workspace's current episodes, for an effective member or an Organization Owner (FR-10). No lock. */
  async listWorkspaceMembers(
    userId: string,
    workspaceId: string,
    query: PageQuery,
  ): Promise<Page<WorkspaceMember>> {
    const workspace = await findWorkspace(this.prisma, workspaceId);
    if (workspace === null) throw new ApiException('NOT_FOUND');
    await requireWorkspaceMember(this.prisma, workspace, userId);
    const after = await afterCursor(
      this.prisma,
      WORKSPACE_MEMBERSHIPS,
      query.cursor,
      Prisma.sql`m.workspace_id = ${workspaceId}::uuid`,
    );
    const rows = await this.prisma.$queryRaw<WorkspaceMemberRow[]>`
      SELECT ${WORKSPACE_MEMBER_COLUMNS}
        FROM workspace_memberships m ${WORKSPACE_MEMBER_JOINS}
       WHERE m.workspace_id = ${workspaceId}::uuid AND m.status <> 'ENDED' AND ${after}
       ORDER BY m.joined_at, m.id
       LIMIT ${query.limit + 1}`;
    return toPage(rows, query.limit, (row) => row.id, toWorkspaceMember);
  }

  /**
   * Ends another member's workspace episode as REMOVED; the organization episode stays as it is
   * (FR-03). Return needs a new invitation (AC-26).
   */
  removeFromWorkspace(
    actorId: string,
    workspaceId: string,
    membershipId: string,
  ): Promise<AdministeredWorkspaceMember> {
    return this.administerWorkspace('remove', actorId, workspaceId, membershipId);
  }

  /** Suspends another member's ACTIVE workspace episode. */
  deactivateInWorkspace(
    actorId: string,
    workspaceId: string,
    membershipId: string,
  ): Promise<AdministeredWorkspaceMember> {
    return this.administerWorkspace('deactivate', actorId, workspaceId, membershipId);
  }

  /**
   * Makes another member's DEACTIVATED workspace episode ACTIVE again, without an invitation
   * (FR-09), whatever the state of the organization episode: the two scopes are independent
   * (AC-26), and the role is effective again only when both are ACTIVE.
   */
  reactivateInWorkspace(
    actorId: string,
    workspaceId: string,
    membershipId: string,
  ): Promise<AdministeredWorkspaceMember> {
    return this.administerWorkspace('reactivate', actorId, workspaceId, membershipId);
  }

  /**
   * Ends the caller's own workspace episode as LEFT (AC-41). No current workspace episode answers
   * 404, an Organization Owner's included; one that is DEACTIVATED at either level answers 403.
   */
  async leaveWorkspace(userId: string, workspaceId: string): Promise<void> {
    const target: LogTarget = { workspaceId };
    await this.logged('membership.leave', userId, target, async (context) => {
      const { tx, lockRows } = context;
      const workspace = await lockWorkspace(context, workspaceId, target);
      // No current organization episode means no current workspace episode (the cascade).
      const episode = await currentWorkspaceEpisode(tx, workspaceId, userId);
      if (episode === null) throw new ApiException('NOT_FOUND');
      target.membershipId = episode.id;
      if (episode.status !== 'ACTIVE' || episode.organizationStatus !== 'ACTIVE') {
        throw new ApiException('FORBIDDEN');
      }
      await lockRows('entity', 'workspace_memberships', [episode.id], 'UPDATE');
      const at = await clockAfterLocks(tx);
      await refuseLastOwner(tx, workspace.organizationId, userId, workspaceId);
      await endWorkspaceEpisode(tx, episode.id, 'LEFT', userId, at);
      await invalidateWorkspaceInvitations(tx, workspace, userId, at);
      await releaseHandlers(context, {
        organizationId: workspace.organizationId,
        workspaceId,
        userId,
        reason: 'HANDLER_LEFT',
        at,
      });
      this.signalMembership(context, userId, { workspaceIds: [workspaceId] });
      this.journalAfterCommit(context, [
        {
          type: 'MEMBERSHIP_ENDED',
          userId,
          organizationId: workspace.organizationId,
          workspaceId,
          membershipId: episode.id,
        },
      ]);
    });
  }

  /**
   * One administration command by an effective Workspace Owner or an active Organization Owner
   * on another current episode of the workspace (FR-09). Checks, in order: the workspace exists
   * (404); the actor's authority under the locks (404, 403); the episode is current and in this
   * workspace (404); it is not the actor's own (403); it is not already in the target state
   * (409); then, under the episode's lock, the last owner (409).
   */
  private administerWorkspace(
    command: Command,
    actorId: string,
    workspaceId: string,
    membershipId: string,
  ): Promise<AdministeredWorkspaceMember> {
    const target: LogTarget = { workspaceId, membershipId };
    return this.logged(`membership.${command}`, actorId, target, async (context) => {
      const { tx, lockRows } = context;
      const workspace = await lockWorkspace(context, workspaceId, target);
      await requireWorkspaceAdministrator(tx, workspace, actorId);
      const [subject] = await tx.$queryRaw<{ userId: string; status: MembershipStatus }[]>`
        SELECT user_id AS "userId", status::text AS status FROM workspace_memberships
         WHERE id = ${membershipId}::uuid AND workspace_id = ${workspaceId}::uuid
           AND status <> 'ENDED'`;
      if (subject === undefined) throw new ApiException('NOT_FOUND');
      if (subject.userId === actorId) throw new ApiException('FORBIDDEN');
      const goal = command === 'reactivate' ? 'ACTIVE' : 'DEACTIVATED';
      if (command !== 'remove' && subject.status === goal) {
        throw new ApiException('MEMBERSHIP_STATE_CONFLICT');
      }
      await lockRows('entity', 'workspace_memberships', [membershipId], 'UPDATE');
      const at = await clockAfterLocks(tx);
      if (command === 'reactivate') {
        await tx.$executeRaw`
          UPDATE workspace_memberships
             SET status = 'ACTIVE', deactivated_at = NULL, updated_at = ${at}
           WHERE id = ${membershipId}::uuid`;
        await insertEvent(tx, 'workspace_membership_id', membershipId, actorId, 'REACTIVATED', at);
      } else {
        await refuseLastOwner(tx, workspace.organizationId, subject.userId, workspaceId);
        if (command === 'remove') {
          await endWorkspaceEpisode(tx, membershipId, 'REMOVED', actorId, at);
        } else {
          await tx.$executeRaw`
            UPDATE workspace_memberships
               SET status = 'DEACTIVATED', deactivated_at = ${at}, updated_at = ${at}
             WHERE id = ${membershipId}::uuid`;
          await insertEvent(
            tx,
            'workspace_membership_id',
            membershipId,
            actorId,
            'DEACTIVATED',
            at,
          );
        }
        await invalidateWorkspaceInvitations(tx, workspace, subject.userId, at);
        await releaseHandlers(context, {
          organizationId: workspace.organizationId,
          workspaceId,
          userId: subject.userId,
          reason: RELEASE_REASON[command],
          at,
        });
      }
      const [row] = await tx.$queryRaw<WorkspaceMemberRow[]>`
        SELECT ${WORKSPACE_MEMBER_COLUMNS}
          FROM workspace_memberships m ${WORKSPACE_MEMBER_JOINS}
         WHERE m.id = ${membershipId}::uuid`;
      if (row === undefined) throw new Error('The administered episode was not read back.');
      this.signalMembership(context, subject.userId, { workspaceIds: [workspaceId] });
      if (command !== 'reactivate') {
        this.journalAfterCommit(context, [
          {
            type: command === 'remove' ? 'MEMBERSHIP_ENDED' : 'MEMBERSHIP_DEACTIVATED',
            userId: subject.userId,
            organizationId: workspace.organizationId,
            workspaceId,
            membershipId,
          },
        ]);
      }
      return toAdministeredWorkspaceMember(row);
    });
  }

  /** Runs one command in a transaction and logs its outcome: OK, or the error code. */
  private async logged<T>(
    event: MembershipEvent,
    userId: string,
    target: LogTarget,
    work: (context: TransactionContext) => Promise<T>,
  ): Promise<T> {
    let result: T;
    try {
      result = await runInTransaction(this.prisma, work, { label: event });
    } catch (error: unknown) {
      if (error instanceof ApiException) this.log('warn', event, error.code, userId, target);
      throw error;
    }
    this.log('info', event, 'OK', userId, target);
    return result;
  }

  private log(
    level: 'info' | 'warn',
    event: MembershipEvent,
    outcome: string,
    userId: string,
    target: LogTarget,
  ): void {
    this.logger.write(level, { event, outcome, userId, ...target }, 'Membership action');
  }
}

/**
 * Locks the workspace's organization row, then the workspace row, FOR UPDATE (System Design
 * §4.8.3), and returns the workspace as read under those locks; 404 NOT_FOUND for an unknown
 * workspace. The first read takes no lock and only learns the organization, which never changes:
 * a pending workspace may be activated before the locks are taken.
 */
async function lockWorkspace(
  { tx, lockRows }: TransactionContext,
  workspaceId: string,
  target: LogTarget,
): Promise<WorkspaceRef> {
  const found = await findWorkspace(tx, workspaceId);
  if (found === null) throw new ApiException('NOT_FOUND');
  target.organizationId = found.organizationId;
  await lockRows('organization', 'organizations', [found.organizationId], 'UPDATE');
  await lockRows('workspace', 'workspaces', [found.id], 'UPDATE');
  const workspace = await findWorkspace(tx, found.id);
  if (workspace === null) throw new Error('The workspace disappeared under its lock.');
  return workspace;
}

/** Ends a workspace episode with `reason` and an event of the same name by `actorId`. */
async function endWorkspaceEpisode(
  tx: Prisma.TransactionClient,
  membershipId: string,
  reason: 'REMOVED' | 'LEFT',
  actorId: string,
  at: Prisma.Sql,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE workspace_memberships
       SET status = 'ENDED', end_reason = ${reason}::membership_end_reason, ended_at = ${at},
           updated_at = ${at}
     WHERE id = ${membershipId}::uuid`;
  await insertEvent(tx, 'workspace_membership_id', membershipId, actorId, reason, at);
}

/**
 * Marks the user's pending invitations of this workspace INVALIDATED when their workspace
 * episode leaves ACTIVE, unless they are an active Organization Owner, whose grant does not
 * depend on the workspace episode: an inviter who lost the authority to grant the role can grant
 * nothing (FR-02), and an owner who issues a replacement must not get the dead one back (D-19).
 * Their other invitations are untouched; INVALIDATED is final (ERD §2.8), so reactivation
 * restores none.
 */
async function invalidateWorkspaceInvitations(
  tx: Prisma.TransactionClient,
  workspace: WorkspaceRef,
  userId: string,
  at: Prisma.Sql,
): Promise<void> {
  if (await isActiveOrganizationOwner(tx, workspace.organizationId, userId)) return;
  await tx.$executeRaw`
    UPDATE invitations SET status = 'INVALIDATED', closed_at = ${at}
     WHERE workspace_id = ${workspace.id}::uuid AND inviter_user_id = ${userId}::uuid
       AND status = 'PENDING'`;
}

/**
 * Locks, FOR UPDATE and in ID order, every workspace in which the user has a current episode in
 * the organization: the scopes a change of the organization episode affects (System Design
 * §4.8.3), and returns their IDs. Read under the organization row lock, which every membership
 * write takes first.
 */
async function lockWorkspaces(
  tx: Prisma.TransactionClient,
  lockRows: TransactionContext['lockRows'],
  organizationId: string,
  userId: string,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ workspaceId: string }[]>`
    SELECT workspace_id AS "workspaceId" FROM workspace_memberships
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
       AND status <> 'ENDED'`;
  const workspaceIds = rows.map((row) => row.workspaceId);
  await lockRows('workspace', 'workspaces', workspaceIds, 'UPDATE');
  return workspaceIds;
}

/**
 * Ends the organization episode with `reason` and an event of the same name, then every current
 * workspace episode of the user in the organization as ORGANIZATION_ENDED, each with an
 * ENDED_BY_ORGANIZATION event (System Design §4.2: removal and departure end descendant
 * memberships atomically). The actor of every event is `actorId`. Returns the workspace episodes
 * it ended, in ID order.
 */
async function endEpisode(
  tx: Prisma.TransactionClient,
  organizationId: string,
  membershipId: string,
  userId: string,
  reason: 'REMOVED' | 'LEFT',
  actorId: string,
  at: Prisma.Sql,
): Promise<EndedWorkspaceEpisode[]> {
  await tx.$executeRaw`
    UPDATE organization_memberships
       SET status = 'ENDED', end_reason = ${reason}::membership_end_reason, ended_at = ${at}
     WHERE id = ${membershipId}::uuid`;
  await insertEvent(tx, 'organization_membership_id', membershipId, actorId, reason, at);
  const ended = await tx.$queryRaw<EndedWorkspaceEpisode[]>`
    UPDATE workspace_memberships
       SET status = 'ENDED', end_reason = 'ORGANIZATION_ENDED', ended_at = ${at},
           updated_at = ${at}
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
       AND status <> 'ENDED'
    RETURNING id, workspace_id AS "workspaceId"`;
  ended.sort((a, b) => a.id.localeCompare(b.id));
  for (const { id } of ended) {
    await insertEvent(tx, 'workspace_membership_id', id, actorId, 'ENDED_BY_ORGANIZATION', at);
  }
  return ended;
}

/** A workspace episode the end of its organization episode ended with it. */
interface EndedWorkspaceEpisode {
  readonly id: string;
  readonly workspaceId: string;
}

/**
 * The security journal events of an ended organization episode: one for it and one for each
 * workspace episode it ended, so a restore replays each by its ID without working out a cascade.
 */
function endedEvents(
  userId: string,
  organizationId: string,
  membershipId: string,
  cascaded: readonly EndedWorkspaceEpisode[],
): SecurityEvent[] {
  return [
    { type: 'MEMBERSHIP_ENDED', userId, organizationId, membershipId },
    ...cascaded.map(({ id, workspaceId }): SecurityEvent => ({
      type: 'MEMBERSHIP_ENDED',
      userId,
      organizationId,
      workspaceId,
      membershipId: id,
    })),
  ];
}

/** Writes one membership event of `type` on the episode, by `actorId`, at `at`. */
export async function insertEvent(
  tx: Prisma.TransactionClient,
  episode: 'organization_membership_id' | 'workspace_membership_id',
  episodeId: string,
  actorId: string,
  type:
    | 'DEACTIVATED'
    | 'REACTIVATED'
    | 'REMOVED'
    | 'LEFT'
    | 'ENDED_BY_ORGANIZATION'
    | 'REVIEWER_GRANTED'
    | 'REVIEWER_REVOKED',
  at: Prisma.Sql,
): Promise<void> {
  // The column name comes from the closed union above, never from a request.
  await tx.$executeRaw`
    INSERT INTO membership_events (id, ${Prisma.raw(episode)}, actor_user_id, event_type,
                                   occurred_at, created_at)
    VALUES (${uuidv7()}::uuid, ${episodeId}::uuid, ${actorId}::uuid,
            ${type}::membership_event_type, ${at}, ${at})`;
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
  at: Prisma.Sql,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE invitations SET status = 'INVALIDATED', closed_at = ${at}
     WHERE organization_id = ${organizationId}::uuid AND inviter_user_id = ${userId}::uuid
       AND status = 'PENDING'`;
}
