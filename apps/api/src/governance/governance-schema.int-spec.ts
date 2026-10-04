// The governance schema on real PostgreSQL (ERD §2.2, §5.1, §5.2, §5.4; B1.14):
// every constraint and trigger is proven by the database rejecting a row, and
// the rejection names the intended constraint. The Q-01, Q-02, Q-16 and Q-18
// query forms are written with the literal predicates their partial indexes
// need, and EXPLAIN shows each index is usable.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import type { PrismaClient } from '../database/prisma-client.js';
import { SqlState, sqlState } from '../database/sql-state.js';
import { createWorkerClient } from '../testing/integration/database.js';
import {
  createInvitation,
  createMembershipEvent,
  createOrganization,
  createOrganizationMembership,
  createWorkspace,
  createWorkspaceMembership,
  createWorkspaceStatusLabel,
} from '../testing/integration/governance-factories.js';
import { createUser } from '../testing/integration/identity-factories.js';

/** foreign_key_violation: a composite FK finds no matching parent row. */
const FOREIGN_KEY_VIOLATION = '23503';
/** restrict_violation: raised for ON DELETE RESTRICT (NO ACTION would raise 23503). */
const RESTRICT_VIOLATION = '23001';
// The triggers raise check_violation with a CONSTRAINT field, but the driver
// adapter passes on only the code and the message, so the triggers are
// recognised by their messages (each test updates one table).
const REVIEW_POLICY_LOCKED = 'review_required cannot change after the first card was created';
const MARKER_DURABLE = 'first_card_created_at cannot change once set';
const PROMOTION_ONLY = 'a membership role changes only from MEMBER to OWNER';

let db: PrismaClient;

beforeAll(() => {
  db = createWorkerClient();
});

afterAll(async () => {
  await db.$disconnect();
});

interface Rejection {
  state: string | undefined;
  /** The error and its driver cause, serialized: carries the constraint name. */
  detail: string;
}

async function rejection(work: Promise<unknown>): Promise<Rejection | undefined> {
  try {
    await work;
  } catch (error) {
    const meta = (error as { meta?: unknown }).meta;
    const message = error instanceof Error ? error.message : String(error);
    return { state: sqlState(error), detail: `${message} ${JSON.stringify(meta ?? {})}` };
  }
  return undefined;
}

/** Expects `work` to be rejected with `state`, naming `constraint` (or a trigger's message). */
async function expectRejected(
  work: Promise<unknown>,
  state: string,
  constraint: string,
): Promise<void> {
  const result = await rejection(work);
  expect(result?.state).toBe(state);
  expect(result?.detail).toContain(constraint);
}

/** A user, an organization they created, and their OWNER episode. */
async function organizationWithOwner() {
  const owner = await createUser(db);
  const organization = await createOrganization(db, { createdByUserId: owner.id });
  const ownerEpisode = await createOrganizationMembership(db, {
    organizationId: organization.id,
    userId: owner.id,
    role: 'OWNER',
  });
  return { owner, organization, ownerEpisode };
}

/** The organization above plus a workspace in it. */
async function workspaceFixture(overrides: { firstCardCreatedAt?: Date | null } = {}) {
  const base = await organizationWithOwner();
  const workspace = await createWorkspace(db, {
    organizationId: base.organization.id,
    createdByUserId: base.owner.id,
    ...overrides,
  });
  return { ...base, workspace };
}

describe('organizations', () => {
  it('rejects a blank or over-long name and an over-long description', async () => {
    const user = await createUser(db);
    await createOrganization(db, {
      createdByUserId: user.id,
      name: 'a'.repeat(100),
      description: 'd'.repeat(1000),
    });

    await expectRejected(
      createOrganization(db, { createdByUserId: user.id, name: '  ' }),
      SqlState.checkViolation,
      'organizations_name_nonblank',
    );
    await expectRejected(
      createOrganization(db, { createdByUserId: user.id, name: 'a'.repeat(101) }),
      SqlState.checkViolation,
      'organizations_name_length',
    );
    await expectRejected(
      createOrganization(db, { createdByUserId: user.id, description: 'd'.repeat(1001) }),
      SqlState.checkViolation,
      'organizations_description_length',
    );
    expect(await db.organization.count()).toBe(1);
  });
});

describe('organization memberships', () => {
  it('rejects a second current episode for the same user and organization', async () => {
    const { organization } = await organizationWithOwner();
    const member = await createUser(db);
    await createOrganizationMembership(db, {
      organizationId: organization.id,
      userId: member.id,
      status: 'DEACTIVATED',
    });

    await expectRejected(
      createOrganizationMembership(db, { organizationId: organization.id, userId: member.id }),
      SqlState.uniqueViolation,
      'organization_memberships_current_key',
    );
  });

  it('accepts a new episode once the earlier one ended', async () => {
    const { organization } = await organizationWithOwner();
    const member = await createUser(db);
    await createOrganizationMembership(db, {
      organizationId: organization.id,
      userId: member.id,
      status: 'ENDED',
      endReason: 'REMOVED',
    });
    await createOrganizationMembership(db, { organizationId: organization.id, userId: member.id });

    expect(await db.organizationMembership.count({ where: { userId: member.id } })).toBe(2);
  });

  it('requires an end reason and an end time exactly when ENDED', async () => {
    const { organization } = await organizationWithOwner();
    const member = await createUser(db);
    const base = { organizationId: organization.id, userId: member.id };

    await expectRejected(
      createOrganizationMembership(db, { ...base, status: 'ENDED', endReason: null }),
      SqlState.checkViolation,
      'organization_memberships_end_reason_iff_ended',
    );
    await expectRejected(
      createOrganizationMembership(db, { ...base, status: 'ENDED', endedAt: null }),
      SqlState.checkViolation,
      'organization_memberships_ended_at_iff_ended',
    );
    await expectRejected(
      createOrganizationMembership(db, { ...base, status: 'ACTIVE', endReason: 'LEFT' }),
      SqlState.checkViolation,
      'organization_memberships_end_reason_iff_ended',
    );
    await expectRejected(
      createOrganizationMembership(db, { ...base, status: 'DEACTIVATED', endedAt: new Date() }),
      SqlState.checkViolation,
      'organization_memberships_ended_at_iff_ended',
    );
  });

  it('rejects an organization episode ended with ORGANIZATION_ENDED', async () => {
    const { organization } = await organizationWithOwner();
    const member = await createUser(db);

    await expectRejected(
      createOrganizationMembership(db, {
        organizationId: organization.id,
        userId: member.id,
        status: 'ENDED',
        endReason: 'ORGANIZATION_ENDED',
      }),
      SqlState.checkViolation,
      'organization_memberships_end_reason_scope',
    );
    // Ending an existing episode that way is rejected too.
    const episode = await createOrganizationMembership(db, {
      organizationId: organization.id,
      userId: member.id,
    });
    await expectRejected(
      db.organizationMembership.update({
        where: { id: episode.id },
        data: { status: 'ENDED', endReason: 'ORGANIZATION_ENDED', endedAt: new Date() },
      }),
      SqlState.checkViolation,
      'organization_memberships_end_reason_scope',
    );
  });

  it('allows MEMBER → OWNER and rejects a demotion', async () => {
    const { organization, ownerEpisode } = await organizationWithOwner();
    const member = await createUser(db);
    const episode = await createOrganizationMembership(db, {
      organizationId: organization.id,
      userId: member.id,
    });

    await db.organizationMembership.update({ where: { id: episode.id }, data: { role: 'OWNER' } });
    await expectRejected(
      db.organizationMembership.update({ where: { id: episode.id }, data: { role: 'MEMBER' } }),
      SqlState.checkViolation,
      PROMOTION_ONLY,
    );
    await expectRejected(
      db.organizationMembership.update({
        where: { id: ownerEpisode.id },
        data: { role: 'MEMBER' },
      }),
      SqlState.checkViolation,
      PROMOTION_ONLY,
    );
    // Other columns still change, with the role unchanged.
    await db.organizationMembership.update({
      where: { id: ownerEpisode.id },
      data: { status: 'DEACTIVATED', deactivatedAt: new Date() },
    });
    const roles = await db.organizationMembership.findMany({ select: { role: true } });
    expect(roles.map((r) => r.role)).toEqual(['OWNER', 'OWNER']);
  });

  it('rejects an invitation that two episodes claim to have been accepted through', async () => {
    const { organization, owner } = await organizationWithOwner();
    const invitation = await createInvitation(db, {
      organizationId: organization.id,
      inviterUserId: owner.id,
      status: 'ACCEPTED',
    });
    const first = await createUser(db);
    const second = await createUser(db);
    await createOrganizationMembership(db, {
      organizationId: organization.id,
      userId: first.id,
      acceptedInvitationId: invitation.id,
    });

    await expectRejected(
      createOrganizationMembership(db, {
        organizationId: organization.id,
        userId: second.id,
        acceptedInvitationId: invitation.id,
      }),
      SqlState.uniqueViolation,
      'organization_memberships_accepted_invitation_id_key',
    );
  });
});

describe('workspaces', () => {
  it('rejects a blank or over-long name and an over-long description', async () => {
    const { organization, owner } = await organizationWithOwner();
    const base = { organizationId: organization.id, createdByUserId: owner.id };
    await createWorkspace(db, { ...base, name: 'a'.repeat(100), description: 'd'.repeat(1000) });

    await expectRejected(
      createWorkspace(db, { ...base, name: '' }),
      SqlState.checkViolation,
      'workspaces_name_nonblank',
    );
    await expectRejected(
      createWorkspace(db, { ...base, name: 'a'.repeat(101) }),
      SqlState.checkViolation,
      'workspaces_name_length',
    );
    await expectRejected(
      createWorkspace(db, { ...base, description: 'd'.repeat(1001) }),
      SqlState.checkViolation,
      'workspaces_description_length',
    );
  });

  it('requires activatedAt exactly when ACTIVE', async () => {
    const { organization, owner } = await organizationWithOwner();
    const base = { organizationId: organization.id, createdByUserId: owner.id };
    await createWorkspace(db, { ...base, status: 'ACTIVE' });

    await expectRejected(
      createWorkspace(db, { ...base, status: 'ACTIVE', activatedAt: null }),
      SqlState.checkViolation,
      'workspaces_activated_at_iff_active',
    );
    await expectRejected(
      createWorkspace(db, { ...base, status: 'PENDING_ACTIVATION', activatedAt: new Date() }),
      SqlState.checkViolation,
      'workspaces_activated_at_iff_active',
    );
  });

  it('allows a reviewRequired change before the first-use marker and rejects it after', async () => {
    const { workspace } = await workspaceFixture();
    await db.workspace.update({ where: { id: workspace.id }, data: { reviewRequired: true } });
    // B2 writes the marker; B1 sets it directly. Setting it together with a
    // policy change is still allowed: the marker was not set before.
    await db.workspace.update({
      where: { id: workspace.id },
      data: { reviewRequired: false, firstCardCreatedAt: new Date() },
    });

    await expectRejected(
      db.workspace.update({ where: { id: workspace.id }, data: { reviewRequired: true } }),
      SqlState.checkViolation,
      REVIEW_POLICY_LOCKED,
    );
    // Other settings still change, and writing the same value is not a change.
    await db.workspace.update({
      where: { id: workspace.id },
      data: { timezone: 'Europe/Berlin', name: 'Renamed', reviewRequired: false },
    });
    const stored = await db.workspace.findUniqueOrThrow({ where: { id: workspace.id } });
    expect(stored.reviewRequired).toBe(false);
    expect(stored.timezone).toBe('Europe/Berlin');
  });

  it('keeps the first-use marker once set, so clearing it cannot unlock reviewRequired', async () => {
    const marker = new Date('2026-10-01T00:00:00Z');
    const { workspace } = await workspaceFixture({ firstCardCreatedAt: marker });

    await expectRejected(
      db.workspace.update({ where: { id: workspace.id }, data: { firstCardCreatedAt: null } }),
      SqlState.checkViolation,
      MARKER_DURABLE,
    );
    await expectRejected(
      db.workspace.update({
        where: { id: workspace.id },
        data: { firstCardCreatedAt: new Date('2026-10-02T00:00:00Z') },
      }),
      SqlState.checkViolation,
      MARKER_DURABLE,
    );
    // Clearing the marker and changing the policy in one statement is rejected too.
    await expectRejected(
      db.workspace.update({
        where: { id: workspace.id },
        data: { firstCardCreatedAt: null, reviewRequired: true },
      }),
      SqlState.checkViolation,
      MARKER_DURABLE,
    );
    const stored = await db.workspace.findUniqueOrThrow({ where: { id: workspace.id } });
    expect(stored.firstCardCreatedAt).toEqual(marker);
    expect(stored.reviewRequired).toBe(workspace.reviewRequired);
  });

  it('rejects a reviewRequired change on a workspace created with the marker set', async () => {
    const { workspace } = await workspaceFixture({ firstCardCreatedAt: new Date() });

    await expectRejected(
      db.workspace.update({ where: { id: workspace.id }, data: { reviewRequired: true } }),
      SqlState.checkViolation,
      REVIEW_POLICY_LOCKED,
    );
  });
});

describe('workspace status labels', () => {
  it('rejects a blank or over-long display name and a second label for one status', async () => {
    const { workspace } = await workspaceFixture();
    await createWorkspaceStatusLabel(db, {
      workspaceId: workspace.id,
      status: 'DONE',
      displayName: 'x'.repeat(40),
    });

    await expectRejected(
      createWorkspaceStatusLabel(db, { workspaceId: workspace.id, displayName: ' ' }),
      SqlState.checkViolation,
      'workspace_status_labels_display_name_nonblank',
    );
    await expectRejected(
      createWorkspaceStatusLabel(db, { workspaceId: workspace.id, displayName: 'x'.repeat(41) }),
      SqlState.checkViolation,
      'workspace_status_labels_display_name_length',
    );
    await expectRejected(
      createWorkspaceStatusLabel(db, { workspaceId: workspace.id, status: 'DONE' }),
      SqlState.uniqueViolation,
      'workspace_status_labels_pkey',
    );
  });

  it('stores every card status as a label', async () => {
    const { workspace } = await workspaceFixture();
    const statuses = [
      'TO_DO',
      'IN_PROGRESS',
      'AWAITING_REVIEW',
      'IN_REVIEW',
      'DONE',
      'CANCELLED',
    ] as const;
    for (const status of statuses) {
      await createWorkspaceStatusLabel(db, { workspaceId: workspace.id, status });
    }
    expect(await db.workspaceStatusLabel.count({ where: { workspaceId: workspace.id } })).toBe(6);
  });
});

describe('workspace memberships', () => {
  /** A workspace and a member with an ACTIVE organization episode. */
  async function memberFixture() {
    const base = await workspaceFixture();
    const member = await createUser(db);
    const memberEpisode = await createOrganizationMembership(db, {
      organizationId: base.organization.id,
      userId: member.id,
    });
    return { ...base, member, memberEpisode };
  }

  it('rejects a workspace episode whose organization episode belongs to another user', async () => {
    const { organization, workspace, member, ownerEpisode } = await memberFixture();

    await expectRejected(
      createWorkspaceMembership(db, {
        workspaceId: workspace.id,
        organizationId: organization.id,
        userId: member.id,
        organizationMembershipId: ownerEpisode.id,
      }),
      FOREIGN_KEY_VIOLATION,
      'workspace_memberships_organization_membership_fkey',
    );
  });

  it('rejects a workspace episode whose organization episode is in another organization', async () => {
    const { organization, workspace, member } = await memberFixture();
    const other = await organizationWithOwner();
    const elsewhere = await createOrganizationMembership(db, {
      organizationId: other.organization.id,
      userId: member.id,
    });

    await expectRejected(
      createWorkspaceMembership(db, {
        workspaceId: workspace.id,
        organizationId: organization.id,
        userId: member.id,
        organizationMembershipId: elsewhere.id,
      }),
      FOREIGN_KEY_VIOLATION,
      'workspace_memberships_organization_membership_fkey',
    );
  });

  it('rejects a workspace episode that names a workspace of another organization', async () => {
    const { organization, member, memberEpisode } = await memberFixture();
    const other = await workspaceFixture();

    await expectRejected(
      createWorkspaceMembership(db, {
        workspaceId: other.workspace.id,
        organizationId: organization.id,
        userId: member.id,
        organizationMembershipId: memberEpisode.id,
        acceptedInvitationId: (
          await createInvitation(db, {
            organizationId: organization.id,
            inviterUserId: member.id,
            status: 'ACCEPTED',
          })
        ).id,
      }),
      FOREIGN_KEY_VIOLATION,
      'workspace_memberships_workspace_fkey',
    );
  });

  it('rejects a second current episode for the same user and workspace', async () => {
    const { organization, workspace, member, memberEpisode } = await memberFixture();
    const base = {
      workspaceId: workspace.id,
      organizationId: organization.id,
      userId: member.id,
      organizationMembershipId: memberEpisode.id,
    };
    await createWorkspaceMembership(db, { ...base, status: 'DEACTIVATED' });

    await expectRejected(
      createWorkspaceMembership(db, base),
      SqlState.uniqueViolation,
      'workspace_memberships_current_key',
    );
    // An ENDED earlier episode does not count.
    await db.workspaceMembership.updateMany({
      where: { userId: member.id },
      data: { status: 'ENDED', endReason: 'REMOVED', endedAt: new Date() },
    });
    await createWorkspaceMembership(db, base);
    expect(await db.workspaceMembership.count({ where: { userId: member.id } })).toBe(2);
  });

  it('requires an end reason and an end time exactly when ENDED, ORGANIZATION_ENDED included', async () => {
    const { organization, workspace, member, memberEpisode } = await memberFixture();
    const base = {
      workspaceId: workspace.id,
      organizationId: organization.id,
      userId: member.id,
      organizationMembershipId: memberEpisode.id,
    };

    await expectRejected(
      createWorkspaceMembership(db, { ...base, status: 'ENDED', endReason: null }),
      SqlState.checkViolation,
      'workspace_memberships_end_reason_iff_ended',
    );
    await expectRejected(
      createWorkspaceMembership(db, { ...base, status: 'ENDED', endedAt: null }),
      SqlState.checkViolation,
      'workspace_memberships_ended_at_iff_ended',
    );
    await expectRejected(
      createWorkspaceMembership(db, { ...base, endReason: 'REMOVED' }),
      SqlState.checkViolation,
      'workspace_memberships_end_reason_iff_ended',
    );
    await expectRejected(
      createWorkspaceMembership(db, { ...base, endedAt: new Date() }),
      SqlState.checkViolation,
      'workspace_memberships_ended_at_iff_ended',
    );
    // ORGANIZATION_ENDED belongs to workspace episodes.
    await createWorkspaceMembership(db, {
      ...base,
      status: 'ENDED',
      endReason: 'ORGANIZATION_ENDED',
    });
  });

  it('allows MEMBER → OWNER and rejects a demotion', async () => {
    const { organization, workspace, member, memberEpisode } = await memberFixture();
    const episode = await createWorkspaceMembership(db, {
      workspaceId: workspace.id,
      organizationId: organization.id,
      userId: member.id,
      organizationMembershipId: memberEpisode.id,
      reviewerEligible: true,
    });

    await db.workspaceMembership.update({ where: { id: episode.id }, data: { role: 'OWNER' } });
    await expectRejected(
      db.workspaceMembership.update({ where: { id: episode.id }, data: { role: 'MEMBER' } }),
      SqlState.checkViolation,
      PROMOTION_ONLY,
    );
    const stored = await db.workspaceMembership.findUniqueOrThrow({ where: { id: episode.id } });
    expect(stored.role).toBe('OWNER');
    expect(stored.reviewerEligible).toBe(true);
  });

  it('defaults reviewer eligibility to false and rejects reuse of an accepted invitation', async () => {
    const { organization, workspace, member, memberEpisode, owner, ownerEpisode } =
      await memberFixture();
    const episode = await createWorkspaceMembership(db, {
      workspaceId: workspace.id,
      organizationId: organization.id,
      userId: member.id,
      organizationMembershipId: memberEpisode.id,
    });
    expect(episode.reviewerEligible).toBe(false);

    await expectRejected(
      createWorkspaceMembership(db, {
        workspaceId: workspace.id,
        organizationId: organization.id,
        userId: owner.id,
        organizationMembershipId: ownerEpisode.id,
        acceptedInvitationId: episode.acceptedInvitationId,
      }),
      SqlState.uniqueViolation,
      'workspace_memberships_accepted_invitation_id_key',
    );
  });
});

describe('membership events', () => {
  it('requires exactly one episode key', async () => {
    const { owner, ownerEpisode, organization, workspace } = await workspaceFixture();
    const workspaceEpisode = await createWorkspaceMembership(db, {
      workspaceId: workspace.id,
      organizationId: organization.id,
      userId: owner.id,
      organizationMembershipId: ownerEpisode.id,
    });
    await createMembershipEvent(db, {
      actorUserId: owner.id,
      organizationMembershipId: ownerEpisode.id,
    });
    await createMembershipEvent(db, {
      actorUserId: owner.id,
      workspaceMembershipId: workspaceEpisode.id,
    });

    await expectRejected(
      createMembershipEvent(db, { actorUserId: owner.id }),
      SqlState.checkViolation,
      'membership_events_one_episode',
    );
    await expectRejected(
      createMembershipEvent(db, {
        actorUserId: owner.id,
        organizationMembershipId: ownerEpisode.id,
        workspaceMembershipId: workspaceEpisode.id,
      }),
      SqlState.checkViolation,
      'membership_events_one_episode',
    );
  });

  it('requires an invitation exactly for PROMOTED_TO_OWNER, used at most once', async () => {
    const { owner, ownerEpisode, organization } = await organizationWithOwner();
    const invitation = await createInvitation(db, {
      organizationId: organization.id,
      inviterUserId: owner.id,
      role: 'OWNER',
      status: 'ACCEPTED',
    });
    const base = { actorUserId: owner.id, organizationMembershipId: ownerEpisode.id };
    await createMembershipEvent(db, {
      ...base,
      eventType: 'PROMOTED_TO_OWNER',
      invitationId: invitation.id,
    });

    await expectRejected(
      createMembershipEvent(db, { ...base, eventType: 'PROMOTED_TO_OWNER' }),
      SqlState.checkViolation,
      'membership_events_invitation_iff_promotion',
    );
    await expectRejected(
      createMembershipEvent(db, { ...base, eventType: 'JOINED', invitationId: invitation.id }),
      SqlState.checkViolation,
      'membership_events_invitation_iff_promotion',
    );
    await expectRejected(
      createMembershipEvent(db, {
        ...base,
        eventType: 'PROMOTED_TO_OWNER',
        invitationId: invitation.id,
      }),
      SqlState.uniqueViolation,
      'membership_events_invitation_id_key',
    );
  });
});

describe('invitations', () => {
  it('rejects a second pending organization invitation for the same email and role', async () => {
    const { organization, owner } = await organizationWithOwner();
    const base = { organizationId: organization.id, inviterUserId: owner.id };
    await createInvitation(db, { ...base, email: 'Invitee@Example.test' });

    // citext: the same address in another case is the same email.
    await expectRejected(
      createInvitation(db, { ...base, email: 'invitee@example.TEST' }),
      SqlState.uniqueViolation,
      'invitations_pending_key',
    );
    // Another role, or a workspace scope, is another invitation.
    await createInvitation(db, { ...base, email: 'invitee@example.test', role: 'OWNER' });
    expect(await db.invitation.count()).toBe(2);
  });

  it('rejects a second pending workspace invitation for the same email, workspace and role', async () => {
    const { organization, owner, workspace } = await workspaceFixture();
    const otherWorkspace = await createWorkspace(db, {
      organizationId: organization.id,
      createdByUserId: owner.id,
    });
    const base = {
      organizationId: organization.id,
      inviterUserId: owner.id,
      email: 'invitee@example.test',
    };
    await createInvitation(db, { ...base, workspaceId: workspace.id });

    await expectRejected(
      createInvitation(db, { ...base, workspaceId: workspace.id }),
      SqlState.uniqueViolation,
      'invitations_pending_key',
    );
    // The organization scope and another workspace are other scopes.
    await createInvitation(db, base);
    await createInvitation(db, { ...base, workspaceId: otherWorkspace.id });
    expect(await db.invitation.count()).toBe(3);
  });

  it('accepts a new pending invitation once the earlier one is no longer pending', async () => {
    const { organization, owner } = await organizationWithOwner();
    const base = {
      organizationId: organization.id,
      inviterUserId: owner.id,
      email: 'invitee@example.test',
    };
    const first = await createInvitation(db, base);
    await db.invitation.update({
      where: { id: first.id },
      data: { status: 'EXPIRED', closedAt: new Date() },
    });
    await createInvitation(db, { ...base, replacesInvitationId: null });

    expect(await db.invitation.count({ where: { status: 'PENDING' } })).toBe(1);
  });

  it('requires acceptedBy and acceptedAt together', async () => {
    const { organization, owner } = await organizationWithOwner();
    const base = {
      organizationId: organization.id,
      inviterUserId: owner.id,
      status: 'ACCEPTED' as const,
    };

    await expectRejected(
      createInvitation(db, { ...base, acceptedByUserId: owner.id }),
      SqlState.checkViolation,
      'invitations_accepted_pair',
    );
    await expectRejected(
      createInvitation(db, { ...base, acceptedAt: new Date() }),
      SqlState.checkViolation,
      'invitations_accepted_pair',
    );
    await createInvitation(db, { ...base, acceptedByUserId: owner.id, acceptedAt: new Date() });
  });

  it('rejects a workspace of another organization, a reused verifier and a second replacement', async () => {
    const { organization, owner } = await organizationWithOwner();
    const other = await workspaceFixture();
    const base = { organizationId: organization.id, inviterUserId: owner.id };

    await expectRejected(
      createInvitation(db, { ...base, workspaceId: other.workspace.id }),
      FOREIGN_KEY_VIOLATION,
      'invitations_workspace_fkey',
    );
    const first = await createInvitation(db, { ...base, status: 'SUPERSEDED' });
    await expectRejected(
      createInvitation(db, { ...base, tokenVerifier: new Uint8Array(first.tokenVerifier) }),
      SqlState.uniqueViolation,
      'invitations_token_verifier_key',
    );
    await createInvitation(db, { ...base, replacesInvitationId: first.id, status: 'SUPERSEDED' });
    await expectRejected(
      createInvitation(db, { ...base, replacesInvitationId: first.id }),
      SqlState.uniqueViolation,
      'invitations_replaces_invitation_id_key',
    );
  });
});

describe('foreign keys', () => {
  it('restricts deleting a referenced user, organization or workspace', async () => {
    const { owner, organization, workspace } = await workspaceFixture();

    expect((await rejection(db.user.delete({ where: { id: owner.id } })))?.state).toBe(
      RESTRICT_VIOLATION,
    );
    expect(
      (await rejection(db.organization.delete({ where: { id: organization.id } })))?.state,
    ).toBe(RESTRICT_VIOLATION);
    await createWorkspaceStatusLabel(db, { workspaceId: workspace.id });
    expect((await rejection(db.workspace.delete({ where: { id: workspace.id } })))?.state).toBe(
      RESTRICT_VIOLATION,
    );
  });

  it('restricts deleting a referenced invitation or episode', async () => {
    const { owner, ownerEpisode, organization, workspace } = await workspaceFixture();
    const episode = await createWorkspaceMembership(db, {
      workspaceId: workspace.id,
      organizationId: organization.id,
      userId: owner.id,
      organizationMembershipId: ownerEpisode.id,
    });

    expect(
      (await rejection(db.invitation.delete({ where: { id: episode.acceptedInvitationId } })))
        ?.state,
    ).toBe(RESTRICT_VIOLATION);
    expect(
      (await rejection(db.organizationMembership.delete({ where: { id: ownerEpisode.id } })))
        ?.state,
    ).toBe(RESTRICT_VIOLATION);
  });
});

// The query forms for the partial indexes (ERD §5.4). The predicate on status
// and role is written as a literal: the planner uses a partial index only when
// it can prove the index predicate from the query's WHERE clause. The email is
// bound as citext so that the citext operator (and the index) applies.
const QUERY_FORMS = [
  {
    id: 'Q-01 workspace',
    index: 'workspace_memberships_active_user_idx',
    sql: `SELECT id, role, reviewer_eligible FROM workspace_memberships
          WHERE user_id = $1::uuid AND workspace_id = $2::uuid AND status = 'ACTIVE'`,
  },
  {
    id: 'Q-01 organization',
    index: 'organization_memberships_active_user_idx',
    sql: `SELECT id, role FROM organization_memberships
          WHERE user_id = $1::uuid AND organization_id = $2::uuid AND status = 'ACTIVE'`,
  },
  {
    id: 'Q-02 workspace',
    index: 'workspace_memberships_active_owner_idx',
    sql: `SELECT count(*) FROM workspace_memberships
          WHERE workspace_id = $1::uuid AND status = 'ACTIVE' AND role = 'OWNER'`,
  },
  {
    id: 'Q-02 organization',
    index: 'organization_memberships_active_owner_idx',
    sql: `SELECT count(*) FROM organization_memberships
          WHERE organization_id = $1::uuid AND status = 'ACTIVE' AND role = 'OWNER'`,
  },
  {
    id: 'Q-16',
    index: 'invitations_pending_email_idx',
    sql: `SELECT id, organization_id, workspace_id, role, expires_at FROM invitations
          WHERE email = $1::citext AND status = 'PENDING'`,
  },
  {
    id: 'Q-18',
    index: 'organization_memberships_ended_idx',
    sql: `SELECT id, end_reason, ended_at FROM organization_memberships
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND status = 'ENDED'
          ORDER BY ended_at DESC LIMIT 1`,
  },
] as const;

const PARAMETERS: Record<(typeof QUERY_FORMS)[number]['id'], readonly string[]> = {
  'Q-01 workspace': [
    '00000000-0000-7000-8000-000000000001',
    '00000000-0000-7000-8000-000000000002',
  ],
  'Q-01 organization': [
    '00000000-0000-7000-8000-000000000001',
    '00000000-0000-7000-8000-000000000003',
  ],
  'Q-02 workspace': ['00000000-0000-7000-8000-000000000002'],
  'Q-02 organization': ['00000000-0000-7000-8000-000000000003'],
  'Q-16': ['invitee@example.test'],
  'Q-18': ['00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000001'],
};

/**
 * Pending invitations to distinct addresses, with fresh statistics. On empty
 * tables the planner may scan the pending UNIQUE (which holds email as its
 * third column) instead of Q-16's index; with rows it chooses by selectivity.
 */
async function seedPendingInvitations(count: number): Promise<void> {
  const { organization, owner } = await organizationWithOwner();
  for (let index = 0; index < count; index += 1) {
    await createInvitation(db, {
      organizationId: organization.id,
      inviterUserId: owner.id,
      email: `seeded-${String(index)}@example.test`,
    });
  }
  await db.$executeRawUnsafe('ANALYZE invitations');
}

describe('partial index query forms (ERD §5.4)', () => {
  it.each(QUERY_FORMS.map((form) => [form.id, form] as const))(
    '%s can use its index',
    async (_id, form) => {
      // Sequential scans disabled: on an empty table the planner would rightly
      // prefer one, and the point here is whether the index is usable at all.
      if (form.id === 'Q-16') await seedPendingInvitations(300);
      const plan = await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
        return tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
          `EXPLAIN (COSTS OFF) ${form.sql}`,
          ...PARAMETERS[form.id],
        );
      });
      const text = plan.map((row) => row['QUERY PLAN']).join('\n');
      expect(text).toMatch(
        new RegExp(
          `(Index Scan|Index Only Scan) using ${form.index}\\b|Bitmap Index Scan on ${form.index}\\b`,
        ),
      );
    },
  );
});
