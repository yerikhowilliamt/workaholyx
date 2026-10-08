// Row fixtures for schema tests. Each inserts with raw SQL (no ORM), generates its UUIDv7 primary
// key with the application's generator (ERD §1.1) and returns the ID. They take any `pg` client, so
// a test can pass `schema.client` or a client that is inside a transaction. A fixture fills only
// what the schema needs; anything else a test cares about is an override or its own SQL.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { uuidv7 } from '../../src/common/ids/uuidv7';

type Queryable = Pick<Client, 'query'>;

export interface UserOverrides {
  email?: string;
  name?: string;
}

/** Inserts a `users` row and returns its ID. The default email is unique per ID. */
export async function insertUser(
  client: Queryable,
  overrides: UserOverrides = {},
): Promise<string> {
  const id = uuidv7();
  await client.query('INSERT INTO users (id, email, name, updated_at) VALUES ($1, $2, $3, now())', [
    id,
    overrides.email ?? `user-${id}@example.test`,
    overrides.name ?? 'Test User',
  ]);
  return id;
}

export interface OrganizationOverrides {
  /** The creating user. When absent, a user is inserted with `insertUser`. */
  createdByUserId?: string;
  name?: string;
  description?: string | null;
}

/** Inserts an `organizations` row and returns its ID. */
export async function insertOrganization(
  client: Queryable,
  overrides: OrganizationOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO organizations (id, name, description, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, now())`,
    [id, overrides.name ?? 'Test Organization', overrides.description ?? null, createdByUserId],
  );
  return id;
}

export interface WorkspaceOverrides {
  /** The parent organization. When absent, one is inserted with `insertOrganization`. */
  organizationId?: string;
  /** The creating user. When absent, a user is inserted with `insertUser`. */
  createdByUserId?: string;
  name?: string;
  description?: string | null;
  status?: 'PENDING_ACTIVATION' | 'ACTIVE';
  /** Must be set exactly when `status` is `ACTIVE`; the fixture does not fill it in. */
  activatedAt?: Date | null;
  reviewRequired?: boolean;
  firstCardCreatedAt?: Date | null;
  timezone?: string;
}

/**
 * Inserts a `workspaces` row and returns its ID. The defaults (`PENDING_ACTIVATION`, review
 * required, `UTC`) are values for tests; the schema itself has no defaults for them.
 */
export async function insertWorkspace(
  client: Queryable,
  overrides: WorkspaceOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  const organizationId =
    overrides.organizationId ?? (await insertOrganization(client, { createdByUserId }));
  await client.query(
    `INSERT INTO workspaces (id, organization_id, name, description, status, activated_at,
       review_required, first_card_created_at, timezone, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
    [
      id,
      organizationId,
      overrides.name ?? 'Test Workspace',
      overrides.description ?? null,
      overrides.status ?? 'PENDING_ACTIVATION',
      overrides.activatedAt ?? null,
      overrides.reviewRequired ?? true,
      overrides.firstCardCreatedAt ?? null,
      overrides.timezone ?? 'UTC',
      createdByUserId,
    ],
  );
  return id;
}

export type Role = 'OWNER' | 'MEMBER';
export type MembershipStatus = 'ACTIVE' | 'DEACTIVATED' | 'ENDED';
export type MembershipEndReason = 'REMOVED' | 'LEFT' | 'ORGANIZATION_ENDED';
export type InvitationStatus =
  'PENDING' | 'ACCEPTED' | 'CANCELLED' | 'SUPERSEDED' | 'INVALIDATED' | 'EXPIRED';
export type MembershipEventType =
  | 'JOINED'
  | 'PROMOTED_TO_OWNER'
  | 'DEACTIVATED'
  | 'REACTIVATED'
  | 'REMOVED'
  | 'LEFT'
  | 'ENDED_BY_ORGANIZATION'
  | 'REVIEWER_GRANTED'
  | 'REVIEWER_REVOKED';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

async function organizationOfWorkspace(client: Queryable, workspaceId: string): Promise<string> {
  const result = await client.query<{ organization_id: string }>(
    'SELECT organization_id FROM workspaces WHERE id = $1',
    [workspaceId],
  );
  const row = result.rows[0];
  if (!row) throw new Error('fixture: workspace not found');
  return row.organization_id;
}

export interface OrganizationMembershipOverrides {
  /** When absent, an organization is inserted with `insertOrganization`. */
  organizationId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  userId?: string;
  role?: Role;
  status?: MembershipStatus;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endReason?: MembershipEndReason | null;
  acceptedInvitationId?: string | null;
  joinedAt?: Date;
  deactivatedAt?: Date | null;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endedAt?: Date | null;
}

/** Inserts an `organization_memberships` row (one episode) and returns its ID. */
export async function insertOrganizationMembership(
  client: Queryable,
  overrides: OrganizationMembershipOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const organizationId = overrides.organizationId ?? (await insertOrganization(client));
  const userId = overrides.userId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO organization_memberships (id, organization_id, user_id, role, status, end_reason,
       accepted_invitation_id, joined_at, deactivated_at, ended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      organizationId,
      userId,
      overrides.role ?? 'MEMBER',
      overrides.status ?? 'ACTIVE',
      overrides.endReason ?? null,
      overrides.acceptedInvitationId ?? null,
      overrides.joinedAt ?? new Date(),
      overrides.deactivatedAt ?? null,
      overrides.endedAt ?? null,
    ],
  );
  return id;
}

export interface InvitationOverrides {
  /**
   * When absent: the organization of `workspaceId` if that is given, otherwise a new organization.
   * Pass both to build an invitation whose workspace belongs to another organization.
   */
  organizationId?: string;
  /** NULL (the default) is an organization invitation. */
  workspaceId?: string | null;
  email?: string;
  role?: Role;
  /** When absent, a user is inserted with `insertUser`. */
  inviterUserId?: string;
  /** A random 32-byte value when absent (a test value, not a derived token). */
  tokenVerifier?: Buffer;
  tokenKeyVersion?: number;
  status?: InvitationStatus;
  expiresAt?: Date;
  replacesInvitationId?: string | null;
  /** Must be set together with `acceptedAt`. */
  acceptedByUserId?: string | null;
  acceptedAt?: Date | null;
  closedAt?: Date | null;
}

/** Inserts an `invitations` row and returns its ID. The default email is unique per ID. */
export async function insertInvitation(
  client: Queryable,
  overrides: InvitationOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const workspaceId = overrides.workspaceId ?? null;
  const organizationId =
    overrides.organizationId ??
    (workspaceId === null
      ? await insertOrganization(client)
      : await organizationOfWorkspace(client, workspaceId));
  const inviterUserId = overrides.inviterUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO invitations (id, organization_id, workspace_id, email, role, inviter_user_id,
       token_verifier, token_key_version, status, expires_at, replaces_invitation_id,
       accepted_by_user_id, accepted_at, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      id,
      organizationId,
      workspaceId,
      overrides.email ?? `invitee-${id}@example.test`,
      overrides.role ?? 'MEMBER',
      inviterUserId,
      overrides.tokenVerifier ?? randomBytes(32),
      overrides.tokenKeyVersion ?? 1,
      overrides.status ?? 'PENDING',
      overrides.expiresAt ?? new Date(Date.now() + SEVEN_DAYS_MS),
      overrides.replacesInvitationId ?? null,
      overrides.acceptedByUserId ?? null,
      overrides.acceptedAt ?? null,
      overrides.closedAt ?? null,
    ],
  );
  return id;
}

export interface WorkspaceMembershipOverrides {
  /** When absent, a workspace is inserted (in `organizationId` if that is given). */
  workspaceId?: string;
  /** When absent: the organization of `workspaceId` if that is given, otherwise a new one. */
  organizationId?: string;
  /** When absent, a user is inserted with `insertUser`. */
  userId?: string;
  /** When absent, an organization episode for `organizationId` and `userId` is inserted. */
  organizationMembershipId?: string;
  /**
   * When absent, an `ACCEPTED` workspace invitation in the organization of the workspace is
   * inserted. Pass your own when `organizationId` and `workspaceId` disagree.
   */
  acceptedInvitationId?: string;
  role?: Role;
  reviewerEligible?: boolean;
  status?: MembershipStatus;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endReason?: MembershipEndReason | null;
  joinedAt?: Date;
  deactivatedAt?: Date | null;
  /** Must be set exactly when `status` is `ENDED`; the fixture does not fill it in. */
  endedAt?: Date | null;
}

/**
 * Inserts a `workspace_memberships` row (one episode) with the rows it must reference, and
 * returns its ID. The defaults give a consistent episode; every override can break one link.
 */
export async function insertWorkspaceMembership(
  client: Queryable,
  overrides: WorkspaceMembershipOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const userId = overrides.userId ?? (await insertUser(client));
  let workspaceId = overrides.workspaceId;
  let organizationId = overrides.organizationId;
  if (workspaceId === undefined) {
    organizationId ??= await insertOrganization(client);
    workspaceId = await insertWorkspace(client, { organizationId });
  } else {
    organizationId ??= await organizationOfWorkspace(client, workspaceId);
  }
  const organizationMembershipId =
    overrides.organizationMembershipId ??
    (await insertOrganizationMembership(client, { organizationId, userId }));
  const acceptedInvitationId =
    overrides.acceptedInvitationId ??
    (await insertInvitation(client, {
      workspaceId,
      role: overrides.role ?? 'MEMBER',
      status: 'ACCEPTED',
      acceptedByUserId: userId,
      acceptedAt: new Date(),
    }));
  await client.query(
    `INSERT INTO workspace_memberships (id, workspace_id, organization_id, user_id,
       organization_membership_id, role, reviewer_eligible, status, end_reason,
       accepted_invitation_id, joined_at, deactivated_at, ended_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())`,
    [
      id,
      workspaceId,
      organizationId,
      userId,
      organizationMembershipId,
      overrides.role ?? 'MEMBER',
      overrides.reviewerEligible ?? false,
      overrides.status ?? 'ACTIVE',
      overrides.endReason ?? null,
      acceptedInvitationId,
      overrides.joinedAt ?? new Date(),
      overrides.deactivatedAt ?? null,
      overrides.endedAt ?? null,
    ],
  );
  return id;
}

export interface MembershipEventOverrides {
  /** When both episode IDs are absent, an organization episode is inserted. */
  organizationMembershipId?: string | null;
  workspaceMembershipId?: string | null;
  /** When absent, a user is inserted with `insertUser`. */
  actorUserId?: string;
  eventType?: MembershipEventType;
  /** Must be set exactly when `eventType` is `PROMOTED_TO_OWNER`; the fixture does not fill it in. */
  invitationId?: string | null;
  occurredAt?: Date;
}

/** Inserts a `membership_events` row and returns its ID. */
export async function insertMembershipEvent(
  client: Queryable,
  overrides: MembershipEventOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const organizationMembershipId =
    overrides.organizationMembershipId ??
    (overrides.workspaceMembershipId == null ? await insertOrganizationMembership(client) : null);
  const actorUserId = overrides.actorUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO membership_events (id, organization_membership_id, workspace_membership_id,
       actor_user_id, event_type, invitation_id, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      organizationMembershipId,
      overrides.workspaceMembershipId ?? null,
      actorUserId,
      overrides.eventType ?? 'JOINED',
      overrides.invitationId ?? null,
      overrides.occurredAt ?? new Date(),
    ],
  );
  return id;
}
