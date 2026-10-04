// Seed-free factories for the governance tables (ERD §2.2), beside the
// identity factories. Each call inserts one row with unique defaults that
// satisfy the schema's CHECKs and returns it; a test passes only the fields it
// cares about. An explicit `null` overrides a default, so a test can write the
// row a constraint must reject. Values are fake: verifiers are random bytes
// that no token derives to, and emails use the reserved `.test` domain.
import type {
  InvitationStatus,
  MembershipEndReason,
  MembershipEventType,
  MembershipStatus,
  Role,
  WorkspaceStatus,
  CardStatus,
} from '../../generated/prisma/client.js';
import { uuidv7 } from '../../database/uuidv7.js';
import { randomVerifier, type FactoryDb } from './identity-factories.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** `value` unless it is undefined; an explicit null is kept, which `??` would replace. */
function given<T>(value: T | undefined, fallback: T): T {
  if (value === undefined) return fallback;
  return value;
}

export interface OrganizationOverrides {
  createdByUserId: string;
  id?: string;
  name?: string;
  description?: string | null;
}

export function createOrganization(db: FactoryDb, overrides: OrganizationOverrides) {
  const id = overrides.id ?? uuidv7();
  return db.organization.create({
    data: {
      id,
      name: overrides.name ?? `Organization ${id}`,
      description: given(overrides.description, null),
      createdByUserId: overrides.createdByUserId,
    },
  });
}

export interface OrganizationMembershipOverrides {
  organizationId: string;
  userId: string;
  id?: string;
  role?: Role;
  status?: MembershipStatus;
  /** Defaults to `LEFT` for an ENDED episode, otherwise NULL. */
  endReason?: MembershipEndReason | null;
  acceptedInvitationId?: string | null;
  joinedAt?: Date;
  deactivatedAt?: Date | null;
  /** Defaults to now for an ENDED episode, otherwise NULL. */
  endedAt?: Date | null;
}

export function createOrganizationMembership(
  db: FactoryDb,
  overrides: OrganizationMembershipOverrides,
) {
  const status = overrides.status ?? 'ACTIVE';
  const ended = status === 'ENDED';
  return db.organizationMembership.create({
    data: {
      id: overrides.id ?? uuidv7(),
      organizationId: overrides.organizationId,
      userId: overrides.userId,
      role: overrides.role ?? 'MEMBER',
      status,
      endReason: given(overrides.endReason, ended ? 'LEFT' : null),
      acceptedInvitationId: given(overrides.acceptedInvitationId, null),
      joinedAt: overrides.joinedAt ?? new Date(),
      deactivatedAt: given(overrides.deactivatedAt, status === 'DEACTIVATED' ? new Date() : null),
      endedAt: given(overrides.endedAt, ended ? new Date() : null),
    },
  });
}

export interface WorkspaceOverrides {
  organizationId: string;
  createdByUserId: string;
  id?: string;
  name?: string;
  description?: string | null;
  status?: WorkspaceStatus;
  /** Defaults to now for an ACTIVE workspace, otherwise NULL. */
  activatedAt?: Date | null;
  reviewRequired?: boolean;
  /** The B2 first-use marker; B1 tests set it directly. */
  firstCardCreatedAt?: Date | null;
  timezone?: string;
}

export function createWorkspace(db: FactoryDb, overrides: WorkspaceOverrides) {
  const id = overrides.id ?? uuidv7();
  const status = overrides.status ?? 'PENDING_ACTIVATION';
  return db.workspace.create({
    data: {
      id,
      organizationId: overrides.organizationId,
      name: overrides.name ?? `Workspace ${id}`,
      description: given(overrides.description, null),
      status,
      activatedAt: given(overrides.activatedAt, status === 'ACTIVE' ? new Date() : null),
      reviewRequired: overrides.reviewRequired ?? false,
      firstCardCreatedAt: given(overrides.firstCardCreatedAt, null),
      timezone: overrides.timezone ?? 'UTC',
      createdByUserId: overrides.createdByUserId,
    },
  });
}

export interface WorkspaceStatusLabelOverrides {
  workspaceId: string;
  status?: CardStatus;
  displayName?: string;
}

export function createWorkspaceStatusLabel(
  db: FactoryDb,
  overrides: WorkspaceStatusLabelOverrides,
) {
  return db.workspaceStatusLabel.create({
    data: {
      workspaceId: overrides.workspaceId,
      status: overrides.status ?? 'TO_DO',
      displayName: overrides.displayName ?? 'To Do',
    },
  });
}

export interface InvitationOverrides {
  organizationId: string;
  inviterUserId: string;
  id?: string;
  workspaceId?: string | null;
  email?: string;
  role?: Role;
  status?: InvitationStatus;
  tokenVerifier?: Uint8Array<ArrayBuffer>;
  tokenKeyVersion?: number;
  expiresAt?: Date;
  replacesInvitationId?: string | null;
  acceptedByUserId?: string | null;
  acceptedAt?: Date | null;
  closedAt?: Date | null;
}

export function createInvitation(db: FactoryDb, overrides: InvitationOverrides) {
  const id = overrides.id ?? uuidv7();
  return db.invitation.create({
    data: {
      id,
      organizationId: overrides.organizationId,
      workspaceId: given(overrides.workspaceId, null),
      email: overrides.email ?? `invitee-${id}@example.test`,
      role: overrides.role ?? 'MEMBER',
      inviterUserId: overrides.inviterUserId,
      tokenVerifier: overrides.tokenVerifier ?? randomVerifier(),
      tokenKeyVersion: overrides.tokenKeyVersion ?? 1,
      status: overrides.status ?? 'PENDING',
      expiresAt: overrides.expiresAt ?? new Date(Date.now() + 7 * DAY_MS),
      replacesInvitationId: given(overrides.replacesInvitationId, null),
      acceptedByUserId: given(overrides.acceptedByUserId, null),
      acceptedAt: given(overrides.acceptedAt, null),
      closedAt: given(overrides.closedAt, null),
    },
  });
}

export interface WorkspaceMembershipOverrides {
  workspaceId: string;
  organizationId: string;
  userId: string;
  organizationMembershipId: string;
  /** Defaults to a new ACCEPTED invitation to this workspace, accepted by the user. */
  acceptedInvitationId?: string;
  id?: string;
  role?: Role;
  reviewerEligible?: boolean;
  status?: MembershipStatus;
  /** Defaults to `LEFT` for an ENDED episode, otherwise NULL. */
  endReason?: MembershipEndReason | null;
  joinedAt?: Date;
  deactivatedAt?: Date | null;
  /** Defaults to now for an ENDED episode, otherwise NULL. */
  endedAt?: Date | null;
}

export async function createWorkspaceMembership(
  db: FactoryDb,
  overrides: WorkspaceMembershipOverrides,
) {
  const status = overrides.status ?? 'ACTIVE';
  const ended = status === 'ENDED';
  const role = overrides.role ?? 'MEMBER';
  const acceptedInvitationId =
    overrides.acceptedInvitationId ??
    (
      await createInvitation(db, {
        organizationId: overrides.organizationId,
        workspaceId: overrides.workspaceId,
        inviterUserId: overrides.userId,
        role,
        status: 'ACCEPTED',
        acceptedByUserId: overrides.userId,
        acceptedAt: new Date(),
        closedAt: new Date(),
      })
    ).id;
  return db.workspaceMembership.create({
    data: {
      id: overrides.id ?? uuidv7(),
      workspaceId: overrides.workspaceId,
      organizationId: overrides.organizationId,
      userId: overrides.userId,
      organizationMembershipId: overrides.organizationMembershipId,
      role,
      reviewerEligible: overrides.reviewerEligible ?? false,
      status,
      endReason: given(overrides.endReason, ended ? 'LEFT' : null),
      acceptedInvitationId,
      joinedAt: overrides.joinedAt ?? new Date(),
      deactivatedAt: given(overrides.deactivatedAt, status === 'DEACTIVATED' ? new Date() : null),
      endedAt: given(overrides.endedAt, ended ? new Date() : null),
    },
  });
}

export interface MembershipEventOverrides {
  actorUserId: string;
  organizationMembershipId?: string | null;
  workspaceMembershipId?: string | null;
  id?: string;
  eventType?: MembershipEventType;
  invitationId?: string | null;
  occurredAt?: Date;
}

export function createMembershipEvent(db: FactoryDb, overrides: MembershipEventOverrides) {
  return db.membershipEvent.create({
    data: {
      id: overrides.id ?? uuidv7(),
      organizationMembershipId: given(overrides.organizationMembershipId, null),
      workspaceMembershipId: given(overrides.workspaceMembershipId, null),
      actorUserId: overrides.actorUserId,
      eventType: overrides.eventType ?? 'JOINED',
      invitationId: given(overrides.invitationId, null),
      occurredAt: overrides.occurredAt ?? new Date(),
    },
  });
}
