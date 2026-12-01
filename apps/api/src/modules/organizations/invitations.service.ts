import { Injectable } from '@nestjs/common';
import type {
  CreateInvitationRequest,
  Invitation,
  InvitationStatus,
  PageQuery,
  Role,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction, type TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { deriveCurrentEmailedToken, tokenVerifier } from '../../common/tokens/emailed-tokens';
import { Prisma } from '../../generated/prisma/client';
import { enqueueJob, invitationEmailJob } from '../jobs/job-queue';
import { requireOrganizationOwner } from './access';
import { afterCursor, type CursorList, type Page, toPage } from './organizations.service';

// Organization invitations (PRD FR-02, FR-05; ERD Invitation; System Design §8.1). Every write
// locks the organization row FOR UPDATE, reads the caller's authority under it, then locks the
// invitation row (System Design §4.8.3), so two writes on one organization's invitations queue.
// The token is derived from the row ID and never stored or returned: the worker derives it again
// for the email. Each write logs one line with IDs and an outcome code, never an address.

type InvitationEvent = 'invitation.create' | 'invitation.cancel' | 'invitation.resend';

interface InvitationRow {
  readonly id: string;
  readonly email: string;
  readonly role: Role;
  readonly status: InvitationStatus;
  readonly inviterUserId: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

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

const COLUMNS = Prisma.sql`i.id, i.email::text AS email, i.role::text AS role,
  i.status::text AS status, i.inviter_user_id AS "inviterUserId", i.expires_at AS "expiresAt",
  i.created_at AS "createdAt"`;

// Organization invitations only. A workspace invitation is listed and addressed under its
// workspace; under these routes it does not exist.
const scopeOf = (organizationId: string): Prisma.Sql =>
  Prisma.sql`i.organization_id = ${organizationId}::uuid AND i.workspace_id IS NULL`;

function toInvitation(row: InvitationRow): Invitation {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    status: row.status,
    inviterUserId: row.inviterUserId,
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
  ) {}

  /**
   * Issues an organization invitation for an active OWNER (FR-05). A pending, unexpired one for
   * the same address and role is returned as it is, with no email and no new expiry (D-19); a
   * pending one past its expiry is marked EXPIRED first (ERD §5.2). A recipient who already holds
   * the role answers 409 ALREADY_HAS_ROLE.
   */
  issue(
    userId: string,
    organizationId: string,
    input: CreateInvitationRequest,
  ): Promise<IssuedInvitation> {
    return this.logged('invitation.create', userId, organizationId, async ({ tx, lockRows }) => {
      await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
      await requireOrganizationOwner(tx, organizationId, userId);
      await refuseRoleHolder(tx, organizationId, input.email, input.role);
      // Under the organization lock no other write can add or close a pending row of this scope.
      const [pending] = await tx.$queryRaw<{ id: string }[]>`
        SELECT i.id FROM invitations i
         WHERE ${scopeOf(organizationId)} AND i.email = ${input.email}::citext
           AND i.role = ${input.role}::role AND i.status = 'PENDING'`;
      if (pending !== undefined) {
        await lockRows('entity', 'invitations', [pending.id], 'UPDATE');
        const existing = await currentRow(tx, pending.id);
        if (!existing.expired) return { invitation: toInvitation(existing), created: false };
        await tx.$executeRaw`
          UPDATE invitations SET status = 'EXPIRED', closed_at = now()
           WHERE id = ${pending.id}::uuid`;
      }
      const created = await this.insert(tx, organizationId, userId, input, null);
      return { invitation: toInvitation(created), created: true };
    });
  }

  /** Cancels a pending, unexpired invitation (FR-02); any other state answers 404. */
  async cancel(userId: string, organizationId: string, invitationId: string): Promise<Invitation> {
    const { invitation } = await this.logged(
      'invitation.cancel',
      userId,
      organizationId,
      async ({ tx, lockRows }) => {
        await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
        await requireOrganizationOwner(tx, organizationId, userId);
        await lockPending(tx, lockRows, organizationId, invitationId);
        const [row] = await tx.$queryRaw<InvitationRow[]>`
          UPDATE invitations AS i SET status = 'CANCELLED', closed_at = now()
           WHERE i.id = ${invitationId}::uuid
          RETURNING ${COLUMNS}`;
        if (row === undefined) throw new Error('The cancelled invitation was not read back.');
        return { invitation: toInvitation(row), created: false };
      },
      invitationId,
    );
    return invitation;
  }

  /**
   * Replaces a pending, unexpired invitation with a new one: new token, new expiry, new email, and
   * the resending owner as its inviter (FR-02, AC-32). The old row becomes SUPERSEDED in the same
   * transaction. Any other state answers 404.
   */
  async resend(userId: string, organizationId: string, invitationId: string): Promise<Invitation> {
    const { invitation } = await this.logged(
      'invitation.resend',
      userId,
      organizationId,
      async ({ tx, lockRows }) => {
        await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
        await requireOrganizationOwner(tx, organizationId, userId);
        const old = await lockPending(tx, lockRows, organizationId, invitationId);
        await refuseRoleHolder(tx, organizationId, old.email, old.role);
        // Before the insert: one PENDING row per address, scope and role (ERD §5.2).
        await tx.$executeRaw`
          UPDATE invitations SET status = 'SUPERSEDED', closed_at = now()
           WHERE id = ${invitationId}::uuid`;
        const created = await this.insert(tx, organizationId, userId, old, invitationId);
        return { invitation: toInvitation(created), created: true };
      },
      invitationId,
    );
    return invitation;
  }

  /** A page of the organization's pending, unexpired invitations, for an active OWNER. No lock. */
  async list(userId: string, organizationId: string, query: PageQuery): Promise<Page<Invitation>> {
    await requireOrganizationOwner(this.prisma, organizationId, userId);
    const scope = scopeOf(organizationId);
    const after = await afterCursor(this.prisma, INVITATIONS, query.cursor, scope);
    const rows = await this.prisma.$queryRaw<InvitationRow[]>`
      SELECT ${COLUMNS} FROM invitations i
       WHERE ${scope} AND i.status = 'PENDING' AND i.expires_at > now() AND ${after}
       ORDER BY i.created_at, i.id
       LIMIT ${query.limit + 1}`;
    return toPage(rows, query.limit, (row) => row.id, toInvitation);
  }

  /**
   * Inserts a PENDING invitation that expires `tokens.invitationSeconds` after the database's
   * now(), and its email job, in the caller's transaction. The verifier is of the token derived
   * from the new row's ID with the current key.
   */
  private async insert(
    tx: Prisma.TransactionClient,
    organizationId: string,
    inviterUserId: string,
    target: { readonly email: string; readonly role: Role },
    replacesInvitationId: string | null,
  ): Promise<InvitationRow> {
    const id = uuidv7();
    const keys = this.config.env.emailedTokenKeys;
    const { version, token } = deriveCurrentEmailedToken(keys, 'INVITATION', id);
    const [row] = await tx.$queryRaw<InvitationRow[]>`
      INSERT INTO invitations AS i (id, organization_id, email, role, inviter_user_id,
                                    token_verifier, token_key_version, status, expires_at,
                                    replaces_invitation_id)
      VALUES (${id}::uuid, ${organizationId}::uuid, ${target.email}::citext,
              ${target.role}::role, ${inviterUserId}::uuid, ${tokenVerifier(token)}, ${version},
              'PENDING',
              now() + ${this.config.values.tokens.invitationSeconds}::integer * interval '1 second',
              ${replacesInvitationId}::uuid)
      RETURNING ${COLUMNS}`;
    if (row === undefined) throw new Error('Inserting an invitation returned no row.');
    await enqueueJob(tx, invitationEmailJob(id));
    return row;
  }

  /** Runs one write in a transaction and logs its outcome: OK, EXISTING, or the error code. */
  private async logged(
    event: InvitationEvent,
    userId: string,
    organizationId: string,
    work: (context: TransactionContext) => Promise<IssuedInvitation>,
    invitationId?: string,
  ): Promise<IssuedInvitation> {
    let result: IssuedInvitation;
    try {
      result = await runInTransaction(this.prisma, work, { label: event });
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.logger.write(
          'warn',
          { event, outcome: error.code, userId, organizationId, invitationId },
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
        organizationId,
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
 * 409 ALREADY_HAS_ROLE when the address belongs to a user with an ACTIVE episode in the
 * organization whose role is the invited one or OWNER, so no owner holds an invitation that
 * acceptance would refuse (D-20). A DEACTIVATED or ENDED episode does not count.
 */
async function refuseRoleHolder(
  tx: Prisma.TransactionClient,
  organizationId: string,
  email: string,
  role: Role,
): Promise<void> {
  const holders = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM organization_memberships m JOIN users u ON u.id = m.user_id
     WHERE m.organization_id = ${organizationId}::uuid AND u.email = ${email}::citext
       AND m.status = 'ACTIVE' AND (m.role = 'OWNER' OR m.role = ${role}::role)`;
  if (holders.length > 0) throw new ApiException('ALREADY_HAS_ROLE');
}

async function currentRow(tx: Prisma.TransactionClient, invitationId: string): Promise<CurrentRow> {
  const [row] = await tx.$queryRaw<CurrentRow[]>`
    SELECT ${COLUMNS}, i.expires_at <= now() AS expired
      FROM invitations i WHERE i.id = ${invitationId}::uuid`;
  if (row === undefined) throw new Error('The invitation disappeared under its lock.');
  return row;
}

/**
 * Locks the organization invitation `invitationId` and returns it while it is PENDING and
 * unexpired; anything else, another organization's or a workspace invitation included, is 404.
 * The row is found before it is locked, so no other organization's row is ever locked here.
 */
async function lockPending(
  tx: Prisma.TransactionClient,
  lockRows: TransactionContext['lockRows'],
  organizationId: string,
  invitationId: string,
): Promise<CurrentRow> {
  const [found] = await tx.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM invitations i WHERE i.id = ${invitationId}::uuid AND ${scopeOf(organizationId)}`;
  if (found === undefined) throw new ApiException('NOT_FOUND');
  await lockRows('entity', 'invitations', [invitationId], 'UPDATE');
  const row = await currentRow(tx, invitationId);
  if (row.status !== 'PENDING' || row.expired) throw new ApiException('NOT_FOUND');
  return row;
}
