import { Injectable } from '@nestjs/common';
import type {
  AcceptInvitationRequest,
  CreateInvitationRequest,
  Invitation,
  InvitationAcceptance,
  InvitationStatus,
  MyInvitation,
  PageQuery,
  Role,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction, type TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import {
  deriveCurrentEmailedToken,
  isEmailedTokenFormat,
  tokenVerifier,
} from '../../common/tokens/emailed-tokens';
import { Prisma } from '../../generated/prisma/client';
import { enqueueJob, invitationEmailJob } from '../jobs/job-queue';
import { RealtimePublisher, scopeSignal } from '../realtime/realtime-publisher';
import { RealtimeRevocation } from '../realtime/revocation';
import {
  canAdministerWorkspace,
  clockAfterLocks,
  currentOrganizationEpisode,
  currentWorkspaceEpisode,
  findWorkspace,
  isActiveOrganizationOwner,
  refuseReadmission,
  requireOrganizationOwner,
  requireWorkspaceAdministrator,
  type WorkspaceRef,
} from './access';
import { afterCursor, type CursorList, type Page, toPage } from './organizations.service';

// Organization and workspace invitations (PRD FR-02, FR-05, FR-07; ERD Invitation; System Design
// §8.1). Every write locks the organization row FOR UPDATE, for a workspace invitation then the
// workspace row FOR UPDATE, reads the caller's authority under them, then locks the invitation
// row (System Design §4.8.3), so two writes on one organization's invitations queue. The token is
// derived from the row ID and never stored or returned: the worker derives it again for the
// email. Each write logs one line with IDs and an outcome code, never an address.

type InvitationEvent = 'invitation.create' | 'invitation.cancel' | 'invitation.resend';

/** The scope a route names: an organization's own invitations, or a workspace's. */
export type InvitationScopeRef =
  { readonly organizationId: string } | { readonly workspaceId: string };

/** A scope resolved under its locks: the workspace is null at organization scope. */
interface Scope {
  readonly organizationId: string;
  readonly workspace: WorkspaceRef | null;
}

/** The IDs of a log line, filled in as the transaction learns them. */
interface LogTarget {
  organizationId?: string;
  workspaceId?: string;
  invitationId?: string;
}

interface InvitationRow {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly email: string;
  readonly role: Role;
  readonly status: InvitationStatus;
  readonly inviterUserId: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

interface MyInvitationRow {
  readonly id: string;
  readonly organizationId: string;
  readonly organizationName: string;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly role: Role;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

/** What an acceptance committed: a grant, or the INVALIDATED mark of a dead inviter (answers 400). */
type AcceptResult =
  | { readonly kind: 'granted'; readonly acceptance: InvitationAcceptance }
  | { readonly kind: 'invalidated' };

interface CurrentRow extends InvitationRow {
  /** Past `expires_at` in database time (ADR-0001). */
  readonly expired: boolean;
}

/** The answer of an issue: a new invitation (201) or the pending one that already exists (200). */
export interface IssuedInvitation {
  readonly invitation: Invitation;
  readonly created: boolean;
}

const INVITATIONS: CursorList = { table: 'invitations', alias: 'i', time: 'created_at' };

// A sub-select, not a join, so the same list serves RETURNING.
const COLUMNS = Prisma.sql`i.id, i.workspace_id AS "workspaceId",
  (SELECT w.name FROM workspaces w WHERE w.id = i.workspace_id) AS "workspaceName",
  i.email::text AS email, i.role::text AS role, i.status::text AS status,
  i.inviter_user_id AS "inviterUserId", i.expires_at AS "expiresAt", i.created_at AS "createdAt"`;

// The invitations a command of the scope addresses: an organization's own, or one workspace's. A
// workspace invitation is addressed under its workspace only, where its authority is checked.
const scopeOf = ({ organizationId, workspace }: Scope): Prisma.Sql =>
  workspace === null
    ? Prisma.sql`i.organization_id = ${organizationId}::uuid AND i.workspace_id IS NULL`
    : Prisma.sql`i.organization_id = ${organizationId}::uuid
        AND i.workspace_id = ${workspace.id}::uuid`;

// What the scope's list shows: an organization's list also holds its workspace invitations.
const listScopeOf = (scope: Scope): Prisma.Sql =>
  scope.workspace === null
    ? Prisma.sql`i.organization_id = ${scope.organizationId}::uuid`
    : scopeOf(scope);

function workspaceOf(row: {
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
}): Invitation['workspace'] {
  return row.workspaceId === null ? null : { id: row.workspaceId, name: row.workspaceName ?? '' };
}

function toInvitation(row: InvitationRow): Invitation {
  return {
    id: row.id,
    workspace: workspaceOf(row),
    email: row.email,
    role: row.role,
    status: row.status,
    inviterUserId: row.inviterUserId,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

function toMyInvitation(row: MyInvitationRow): MyInvitation {
  return {
    id: row.id,
    organization: { id: row.organizationId, name: row.organizationName },
    workspace: workspaceOf(row),
    role: row.role,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly logger: ApiLogger,
    private readonly publisher: RealtimePublisher,
    private readonly revocation: RealtimeRevocation,
  ) {}

  /** After COMMIT: the scope's invitation list changed (the organization's page holds both). */
  private signalInvitations({ afterCommit }: TransactionContext, scope: Scope): void {
    const signal =
      scope.workspace === null
        ? scopeSignal('organization', scope.organizationId)
        : scopeSignal('workspace', scope.workspace.id);
    afterCommit(() => {
      this.publisher.publish([signal]);
    });
  }

  /**
   * Issues an invitation of the scope: at organization scope for an active OWNER (FR-05), at
   * workspace scope for an effective Workspace Owner or an active Organization Owner (FR-07).
   * Checks, in order, under the locks: authority (404, 403); a pending workspace takes OWNER
   * invitations only (409 WORKSPACE_NOT_ACTIVE, FR-06); a recipient who already holds the role
   * (409 ALREADY_HAS_ROLE); readmission of a removed recipient (403, D-24). A pending, unexpired
   * one for the same address, scope and role is then returned as it is, with no email and no new
   * expiry (D-19); a pending one past its expiry is marked EXPIRED first (ERD §5.2).
   */
  issue(
    userId: string,
    ref: InvitationScopeRef,
    input: CreateInvitationRequest,
  ): Promise<IssuedInvitation> {
    return this.logged('invitation.create', userId, ref, async (context, target) => {
      const { tx, lockRows } = context;
      const scope = await openScope(context, userId, ref, target);
      if (scope.workspace?.status === 'PENDING_ACTIVATION' && input.role !== 'OWNER') {
        throw new ApiException('WORKSPACE_NOT_ACTIVE');
      }
      await refuseRoleHolder(tx, scope, input.email, input.role);
      await refuseReadmissionOf(tx, scope, input.email, userId);
      // Under the organization lock no other write can add or close a pending row of this scope.
      const [pending] = await tx.$queryRaw<{ id: string }[]>`
        SELECT i.id FROM invitations i
         WHERE ${scopeOf(scope)} AND i.email = ${input.email}::citext
           AND i.role = ${input.role}::role AND i.status = 'PENDING'`;
      if (pending !== undefined) await lockRows('entity', 'invitations', [pending.id], 'UPDATE');
      const at = await clockAfterLocks(tx);
      if (pending !== undefined) {
        const existing = await currentRow(tx, pending.id, at);
        if (!existing.expired) return { invitation: toInvitation(existing), created: false };
        await tx.$executeRaw`
          UPDATE invitations SET status = 'EXPIRED', closed_at = ${at}
           WHERE id = ${pending.id}::uuid`;
      }
      const created = await this.insert(tx, scope, userId, input, null, at);
      this.signalInvitations(context, scope);
      return { invitation: toInvitation(created), created: true };
    });
  }

  /** Cancels a pending, unexpired invitation of the scope (FR-02); any other state answers 404. */
  async cancel(userId: string, ref: InvitationScopeRef, invitationId: string): Promise<Invitation> {
    const { invitation } = await this.logged(
      'invitation.cancel',
      userId,
      ref,
      async (context, target) => {
        const scope = await openScope(context, userId, ref, target);
        const { at } = await lockPending(context, scope, invitationId);
        const [row] = await context.tx.$queryRaw<InvitationRow[]>`
          UPDATE invitations AS i SET status = 'CANCELLED', closed_at = ${at}
           WHERE i.id = ${invitationId}::uuid
          RETURNING ${COLUMNS}`;
        if (row === undefined) throw new Error('The cancelled invitation was not read back.');
        this.signalInvitations(context, scope);
        return { invitation: toInvitation(row), created: false };
      },
      invitationId,
    );
    return invitation;
  }

  /**
   * Replaces a pending, unexpired invitation of the scope with a new one: new token, new expiry,
   * new email, and the resending administrator as its inviter (FR-02, AC-32), after the checks
   * an issue makes of the recipient. The old row becomes SUPERSEDED in the same transaction. Any
   * other state answers 404.
   */
  async resend(userId: string, ref: InvitationScopeRef, invitationId: string): Promise<Invitation> {
    const { invitation } = await this.logged(
      'invitation.resend',
      userId,
      ref,
      async (context, target) => {
        const { tx } = context;
        const scope = await openScope(context, userId, ref, target);
        const { invitation: old, at } = await lockPending(context, scope, invitationId);
        await refuseRoleHolder(tx, scope, old.email, old.role);
        await refuseReadmissionOf(tx, scope, old.email, userId);
        // Before the insert: one PENDING row per address, scope and role (ERD §5.2).
        await tx.$executeRaw`
          UPDATE invitations SET status = 'SUPERSEDED', closed_at = ${at}
           WHERE id = ${invitationId}::uuid`;
        const created = await this.insert(tx, scope, userId, old, invitationId, at);
        this.signalInvitations(context, scope);
        return { invitation: toInvitation(created), created: true };
      },
      invitationId,
    );
    return invitation;
  }

  /**
   * A page of the scope's pending, unexpired invitations, for those who may issue them. An
   * organization's page also holds its workspace invitations, each naming its workspace. No lock.
   */
  async list(userId: string, ref: InvitationScopeRef, query: PageQuery): Promise<Page<Invitation>> {
    const scope = await readScope(this.prisma, userId, ref);
    const where = listScopeOf(scope);
    const after = await afterCursor(this.prisma, INVITATIONS, query.cursor, where);
    const rows = await this.prisma.$queryRaw<InvitationRow[]>`
      SELECT ${COLUMNS} FROM invitations i
       WHERE ${where} AND i.status = 'PENDING' AND i.expires_at > now() AND ${after}
       ORDER BY i.created_at, i.id
       LIMIT ${query.limit + 1}`;
    return toPage(rows, query.limit, (row) => row.id, toInvitation);
  }

  /**
   * Accepts an invitation by its emailed token (FR-02, D-15, D-20, D-24). Every dead token
   * (unknown, not PENDING, expired) answers the same 400 TOKEN_INVALID, so the answer says nothing
   * about the invitation. Checks, in order, under the organization row, the workspace row of a
   * workspace invitation and then the invitation row, FOR UPDATE: usable; the caller's address is
   * the invited one (403); the inviter may still grant it, otherwise the invitation becomes
   * invalid (FR-02): the INVALIDATED mark commits and the answer is 400; readmission of a removed
   * caller (403 READMISSION_NOT_ALLOWED, D-24); then the caller's current episodes (see grant and
   * grantWorkspace). Every 403 and 409 leaves the invitation PENDING.
   */
  async accept(userId: string, input: AcceptInvitationRequest): Promise<InvitationAcceptance> {
    const event = 'invitation.accept';
    let target: LogTarget = {};
    let result: AcceptResult;
    try {
      result = await runInTransaction(
        this.prisma,
        async ({ tx, lockRows, afterCommit }): Promise<AcceptResult> => {
          if (!isEmailedTokenFormat(input.token)) throw new ApiException('TOKEN_INVALID');
          // Unlocked: only to learn which rows to lock first (System Design §4.8.3).
          const [found] = await tx.$queryRaw<
            { id: string; organizationId: string; workspaceId: string | null }[]
          >`
            SELECT id, organization_id AS "organizationId", workspace_id AS "workspaceId"
              FROM invitations WHERE token_verifier = ${tokenVerifier(input.token)}`;
          if (found === undefined) throw new ApiException('TOKEN_INVALID');
          const { id: invitationId, organizationId, workspaceId } = found;
          target = { organizationId, workspaceId: workspaceId ?? undefined, invitationId };
          await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
          let workspace: WorkspaceRef | null = null;
          if (workspaceId !== null) {
            await lockRows('workspace', 'workspaces', [workspaceId], 'UPDATE');
            workspace = await findWorkspace(tx, workspaceId);
            if (workspace === null) throw new Error('The workspace disappeared under its lock.');
          }
          await lockRows('entity', 'invitations', [invitationId], 'UPDATE');
          const at = await clockAfterLocks(tx);
          // Read again under the locks: a cancel, resend or acceptance may have committed since.
          const invitation = await currentRow(tx, invitationId, at);
          if (invitation.status !== 'PENDING' || invitation.expired) {
            throw new ApiException('TOKEN_INVALID');
          }
          const [caller] = await tx.$queryRaw<{ invited: boolean }[]>`
            SELECT email = ${invitation.email}::citext AS invited FROM users
             WHERE id = ${userId}::uuid`;
          if (caller?.invited !== true) throw new ApiException('INVITATION_EMAIL_MISMATCH');
          const inviterMayGrant =
            workspace === null
              ? await isActiveOrganizationOwner(tx, organizationId, invitation.inviterUserId)
              : await canAdministerWorkspace(tx, workspace, invitation.inviterUserId);
          if (!inviterMayGrant) {
            await tx.$executeRaw`
              UPDATE invitations SET status = 'INVALIDATED', closed_at = ${at}
               WHERE id = ${invitationId}::uuid`;
            return { kind: 'invalidated' };
          }
          // Again at acceptance: the removal may have happened after the issue (D-24).
          if (workspace !== null) {
            await refuseReadmission(tx, organizationId, userId, invitation.inviterUserId);
          }
          const outcome =
            workspace === null
              ? await grant(tx, organizationId, userId, invitation, at)
              : await grantWorkspace(tx, workspace, userId, invitation, at);
          await tx.$executeRaw`
            UPDATE invitations
               SET status = 'ACCEPTED', accepted_by_user_id = ${userId}::uuid, accepted_at = ${at}
             WHERE id = ${invitationId}::uuid`;
          // The recipient's rooms are checked again (harmless for a join; a promotion keeps
          // them). The organization's member and invitation lists changed at either scope.
          const signals = [
            scopeSignal('organization', organizationId),
            ...(workspaceId === null ? [] : [scopeSignal('workspace', workspaceId)]),
          ];
          afterCommit(async () => {
            await this.revocation.revoke(userId);
            this.publisher.publish(signals);
          });
          return {
            kind: 'granted',
            acceptance: { organizationId, workspaceId, role: invitation.role, outcome },
          };
        },
        { label: event },
      );
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.logger.write(
          'warn',
          { event, outcome: error.code, userId, ...target },
          'Invitation action',
        );
      }
      throw error;
    }
    if (result.kind === 'invalidated') {
      this.logger.write(
        'warn',
        { event, outcome: 'INVALIDATED', userId, ...target },
        'Invitation action',
      );
      throw new ApiException('TOKEN_INVALID');
    }
    this.logger.write(
      'info',
      { event, outcome: result.acceptance.outcome, userId, ...target },
      'Invitation action',
    );
    return result.acceptance;
  }

  /**
   * A page of the pending, unexpired invitations addressed to the caller's own email, at both
   * scopes, with the organization's name and the workspace's (ERD Q-16). Any invitation to that
   * address is a valid cursor. No lock.
   */
  async listMine(userId: string, query: PageQuery): Promise<Page<MyInvitation>> {
    const scope = Prisma.sql`i.email = (SELECT email FROM users WHERE id = ${userId}::uuid)`;
    const after = await afterCursor(this.prisma, INVITATIONS, query.cursor, scope);
    const rows = await this.prisma.$queryRaw<MyInvitationRow[]>`
      SELECT i.id, o.id AS "organizationId", o.name AS "organizationName",
             w.id AS "workspaceId", w.name AS "workspaceName", i.role::text AS role,
             i.expires_at AS "expiresAt", i.created_at AS "createdAt"
        FROM invitations i JOIN organizations o ON o.id = i.organization_id
        LEFT JOIN workspaces w ON w.id = i.workspace_id
       WHERE ${scope} AND i.status = 'PENDING' AND i.expires_at > now() AND ${after}
       ORDER BY i.created_at, i.id
       LIMIT ${query.limit + 1}`;
    return toPage(rows, query.limit, (row) => row.id, toMyInvitation);
  }

  /**
   * Inserts a PENDING invitation of the scope created at `at` that expires
   * `tokens.invitationSeconds` after it (FR-02), and its email job, in the caller's transaction.
   * The verifier is of the token derived from the new row's ID with the current key.
   */
  private async insert(
    tx: Prisma.TransactionClient,
    scope: Scope,
    inviterUserId: string,
    target: { readonly email: string; readonly role: Role },
    replacesInvitationId: string | null,
    at: Prisma.Sql,
  ): Promise<InvitationRow> {
    const id = uuidv7();
    const keys = this.config.env.emailedTokenKeys;
    const { version, token } = deriveCurrentEmailedToken(keys, 'INVITATION', id);
    const [row] = await tx.$queryRaw<InvitationRow[]>`
      INSERT INTO invitations AS i (id, organization_id, workspace_id, email, role,
                                    inviter_user_id, token_verifier, token_key_version, status,
                                    expires_at, replaces_invitation_id, created_at)
      VALUES (${id}::uuid, ${scope.organizationId}::uuid, ${scope.workspace?.id ?? null}::uuid,
              ${target.email}::citext, ${target.role}::role, ${inviterUserId}::uuid,
              ${tokenVerifier(token)}, ${version}, 'PENDING',
              ${at} + ${this.config.values.tokens.invitationSeconds}::integer * interval '1 second',
              ${replacesInvitationId}::uuid, ${at})
      RETURNING ${COLUMNS}`;
    if (row === undefined) throw new Error('Inserting an invitation returned no row.');
    await enqueueJob(tx, invitationEmailJob(id));
    return row;
  }

  /** Runs one write in a transaction and logs its outcome: OK, EXISTING, or the error code. */
  private async logged(
    event: InvitationEvent,
    userId: string,
    ref: InvitationScopeRef,
    work: (context: TransactionContext, target: LogTarget) => Promise<IssuedInvitation>,
    invitationId?: string,
  ): Promise<IssuedInvitation> {
    const target: LogTarget = { ...ref, invitationId };
    let result: IssuedInvitation;
    try {
      result = await runInTransaction(this.prisma, (context) => work(context, target), {
        label: event,
      });
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.logger.write(
          'warn',
          { event, outcome: error.code, userId, ...target },
          'Invitation action',
        );
      }
      throw error;
    }
    this.logger.write(
      'info',
      {
        event,
        outcome: result.created || event !== 'invitation.create' ? 'OK' : 'EXISTING',
        userId,
        organizationId: target.organizationId,
        workspaceId: target.workspaceId,
        // The resend's subject and its replacement.
        invitationId: invitationId ?? result.invitation.id,
        replacementId: event === 'invitation.resend' ? result.invitation.id : undefined,
      },
      'Invitation action',
    );
    return result;
  }
}

/**
 * Takes the scope's locks, the organization row and then the workspace row FOR UPDATE, and checks
 * the actor's authority under them (404, 403). The workspace's organization is read before any
 * lock: it never changes. An unknown workspace answers 404 with no lock taken.
 */
async function openScope(
  { tx, lockRows }: TransactionContext,
  userId: string,
  ref: InvitationScopeRef,
  target: LogTarget,
): Promise<Scope> {
  if ('organizationId' in ref) {
    await lockRows('organization', 'organizations', [ref.organizationId], 'UPDATE');
    await requireOrganizationOwner(tx, ref.organizationId, userId);
    return { organizationId: ref.organizationId, workspace: null };
  }
  const found = await findWorkspace(tx, ref.workspaceId);
  if (found === null) throw new ApiException('NOT_FOUND');
  target.organizationId = found.organizationId;
  await lockRows('organization', 'organizations', [found.organizationId], 'UPDATE');
  await lockRows('workspace', 'workspaces', [found.id], 'UPDATE');
  // Read again under its lock: a pending workspace may have been activated since.
  const workspace = await findWorkspace(tx, found.id);
  if (workspace === null) throw new Error('The workspace disappeared under its lock.');
  await requireWorkspaceAdministrator(tx, workspace, userId);
  return { organizationId: workspace.organizationId, workspace };
}

/** As openScope, for a read: no lock. */
async function readScope(
  db: PrismaService,
  userId: string,
  ref: InvitationScopeRef,
): Promise<Scope> {
  if ('organizationId' in ref) {
    await requireOrganizationOwner(db, ref.organizationId, userId);
    return { organizationId: ref.organizationId, workspace: null };
  }
  const workspace = await findWorkspace(db, ref.workspaceId);
  if (workspace === null) throw new ApiException('NOT_FOUND');
  await requireWorkspaceAdministrator(db, workspace, userId);
  return { organizationId: workspace.organizationId, workspace };
}

/**
 * 409 ALREADY_HAS_ROLE when the address belongs to a user with an ACTIVE episode in the scope
 * whose role is the invited one or OWNER, so no administrator holds an invitation that acceptance
 * would refuse (D-20). A DEACTIVATED or ENDED episode does not count; at workspace scope the
 * organization episode's state is left to acceptance.
 */
async function refuseRoleHolder(
  tx: Prisma.TransactionClient,
  { organizationId, workspace }: Scope,
  email: string,
  role: Role,
): Promise<void> {
  const holders =
    workspace === null
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT m.id FROM organization_memberships m JOIN users u ON u.id = m.user_id
           WHERE m.organization_id = ${organizationId}::uuid AND u.email = ${email}::citext
             AND m.status = 'ACTIVE' AND (m.role = 'OWNER' OR m.role = ${role}::role)`
      : await tx.$queryRaw<{ id: string }[]>`
          SELECT m.id FROM workspace_memberships m JOIN users u ON u.id = m.user_id
           WHERE m.workspace_id = ${workspace.id}::uuid AND u.email = ${email}::citext
             AND m.status = 'ACTIVE' AND (m.role = 'OWNER' OR m.role = ${role}::role)`;
  if (holders.length > 0) throw new ApiException('ALREADY_HAS_ROLE');
}

/** D-24 at issue and resend of a workspace invitation, for the account of the address if any. */
async function refuseReadmissionOf(
  tx: Prisma.TransactionClient,
  { organizationId, workspace }: Scope,
  email: string,
  inviterUserId: string,
): Promise<void> {
  if (workspace === null) return;
  const [recipient] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE email = ${email}::citext`;
  await refuseReadmission(tx, organizationId, recipient?.id ?? null, inviterUserId);
}

/**
 * A new organization episode naming the invitation, with a JOINED event by the user; returns its
 * ID. An ended episode is never revived: a new row is the new episode.
 */
async function joinOrganization(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  role: Role,
  invitationId: string,
  at: Prisma.Sql,
): Promise<string> {
  const membershipId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO organization_memberships (id, organization_id, user_id, role, status,
                                          accepted_invitation_id, joined_at, created_at)
    VALUES (${membershipId}::uuid, ${organizationId}::uuid, ${userId}::uuid, ${role}::role,
            'ACTIVE', ${invitationId}::uuid, ${at}, ${at})`;
  await tx.$executeRaw`
    INSERT INTO membership_events (id, organization_membership_id, actor_user_id, event_type,
                                   occurred_at, created_at)
    VALUES (${uuidv7()}::uuid, ${membershipId}::uuid, ${userId}::uuid, 'JOINED', ${at}, ${at})`;
  return membershipId;
}

/**
 * Grants an organization invitation's role by the caller's current episode (D-20, ERD
 * Invitation): none joins; an ACTIVE MEMBER with an OWNER invitation is promoted in the same row,
 * with a PROMOTED_TO_OWNER event naming the invitation, and its workspace episodes are not
 * touched; DEACTIVATED answers 409 MEMBERSHIP_DEACTIVATED; anything else 409 ALREADY_HAS_ROLE.
 */
async function grant(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  invitation: InvitationRow,
  at: Prisma.Sql,
): Promise<InvitationAcceptance['outcome']> {
  const episode = await currentOrganizationEpisode(tx, organizationId, userId);
  if (episode === null) {
    await joinOrganization(tx, organizationId, userId, invitation.role, invitation.id, at);
    return 'JOINED';
  }
  if (episode.status === 'DEACTIVATED') throw new ApiException('MEMBERSHIP_DEACTIVATED');
  if (episode.role !== 'MEMBER' || invitation.role !== 'OWNER') {
    throw new ApiException('ALREADY_HAS_ROLE');
  }
  await tx.$executeRaw`
    UPDATE organization_memberships SET role = 'OWNER' WHERE id = ${episode.id}::uuid`;
  await tx.$executeRaw`
    INSERT INTO membership_events (id, organization_membership_id, actor_user_id, event_type,
                                   invitation_id, occurred_at, created_at)
    VALUES (${uuidv7()}::uuid, ${episode.id}::uuid, ${userId}::uuid, 'PROMOTED_TO_OWNER',
            ${invitation.id}::uuid, ${at}, ${at})`;
  return 'PROMOTED';
}

/**
 * Grants a workspace invitation's role. The organization episode first (D-15): none creates an
 * organization MEMBER episode naming the same invitation, DEACTIVATED answers 409
 * MEMBERSHIP_DEACTIVATED. Then the workspace episode, as grant does at organization scope
 * (D-20): the promotion keeps the row, `joinedAt` and `reviewerEligible`. The first OWNER
 * acceptance of a PENDING_ACTIVATION workspace activates it in the same transaction (FR-06).
 */
async function grantWorkspace(
  tx: Prisma.TransactionClient,
  workspace: WorkspaceRef,
  userId: string,
  invitation: InvitationRow,
  at: Prisma.Sql,
): Promise<InvitationAcceptance['outcome']> {
  const organizationEpisode = await currentOrganizationEpisode(
    tx,
    workspace.organizationId,
    userId,
  );
  if (organizationEpisode?.status === 'DEACTIVATED') {
    throw new ApiException('MEMBERSHIP_DEACTIVATED');
  }
  const organizationMembershipId =
    organizationEpisode?.id ??
    (await joinOrganization(tx, workspace.organizationId, userId, 'MEMBER', invitation.id, at));
  const episode = await currentWorkspaceEpisode(tx, workspace.id, userId);
  let outcome: InvitationAcceptance['outcome'];
  if (episode === null) {
    const membershipId = uuidv7();
    await tx.$executeRaw`
      INSERT INTO workspace_memberships (id, workspace_id, organization_id, user_id,
                                         organization_membership_id, role, status,
                                         accepted_invitation_id, joined_at, updated_at,
                                         created_at)
      VALUES (${membershipId}::uuid, ${workspace.id}::uuid, ${workspace.organizationId}::uuid,
              ${userId}::uuid, ${organizationMembershipId}::uuid, ${invitation.role}::role,
              'ACTIVE', ${invitation.id}::uuid, ${at}, ${at}, ${at})`;
    await tx.$executeRaw`
      INSERT INTO membership_events (id, workspace_membership_id, actor_user_id, event_type,
                                     occurred_at, created_at)
      VALUES (${uuidv7()}::uuid, ${membershipId}::uuid, ${userId}::uuid, 'JOINED', ${at}, ${at})`;
    outcome = 'JOINED';
  } else {
    if (episode.status === 'DEACTIVATED') throw new ApiException('MEMBERSHIP_DEACTIVATED');
    if (episode.role !== 'MEMBER' || invitation.role !== 'OWNER') {
      throw new ApiException('ALREADY_HAS_ROLE');
    }
    await tx.$executeRaw`
      UPDATE workspace_memberships SET role = 'OWNER', updated_at = ${at}
       WHERE id = ${episode.id}::uuid`;
    await tx.$executeRaw`
      INSERT INTO membership_events (id, workspace_membership_id, actor_user_id, event_type,
                                     invitation_id, occurred_at, created_at)
      VALUES (${uuidv7()}::uuid, ${episode.id}::uuid, ${userId}::uuid, 'PROMOTED_TO_OWNER',
              ${invitation.id}::uuid, ${at}, ${at})`;
    outcome = 'PROMOTED';
  }
  if (invitation.role === 'OWNER' && workspace.status === 'PENDING_ACTIVATION') {
    await tx.$executeRaw`
      UPDATE workspaces SET status = 'ACTIVE', activated_at = ${at}, updated_at = ${at}
       WHERE id = ${workspace.id}::uuid`;
  }
  return outcome;
}

/** The invitation, expired when `at`, the write's time, has reached its expiry. */
async function currentRow(
  tx: Prisma.TransactionClient,
  invitationId: string,
  at: Prisma.Sql,
): Promise<CurrentRow> {
  const [row] = await tx.$queryRaw<CurrentRow[]>`
    SELECT ${COLUMNS}, i.expires_at <= ${at} AS expired
      FROM invitations i WHERE i.id = ${invitationId}::uuid`;
  if (row === undefined) throw new Error('The invitation disappeared under its lock.');
  return row;
}

/**
 * Locks the invitation `invitationId` of the scope and returns it while it is PENDING and
 * unexpired, with the write's time read after that last lock; anything else, another scope's
 * included, is 404. The row is found before it is locked, so no other scope's row is ever
 * locked here.
 */
async function lockPending(
  { tx, lockRows }: TransactionContext,
  scope: Scope,
  invitationId: string,
): Promise<{ invitation: CurrentRow; at: Prisma.Sql }> {
  const [found] = await tx.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM invitations i WHERE i.id = ${invitationId}::uuid AND ${scopeOf(scope)}`;
  if (found === undefined) throw new ApiException('NOT_FOUND');
  await lockRows('entity', 'invitations', [invitationId], 'UPDATE');
  const at = await clockAfterLocks(tx);
  const invitation = await currentRow(tx, invitationId, at);
  if (invitation.status !== 'PENDING' || invitation.expired) throw new ApiException('NOT_FOUND');
  return { invitation, at };
}
