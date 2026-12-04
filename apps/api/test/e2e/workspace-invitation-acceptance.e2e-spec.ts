// Workspace invitation acceptance through HTTP on real PostgreSQL: a non-member joins both scopes
// with one invitation (D-15, AC-50), an organization member joins the workspace only, a
// DEACTIVATED organization or workspace episode is refused, a workspace member is promoted in
// place (D-20, V-01), the first owner activates a pending workspace (FR-06, AC-04), readmission of
// a removed person is checked again (D-24, AC-53), the inviter's authority is checked again
// (FR-02), the locks of System Design §4.8.3 with acceptance queued behind a cancel, and the
// invited person's list.
import { type ErrorCode, myInvitationSchema, paginatedEnvelopeSchema } from '@workaholyx/contracts';
import type { LockEvent } from '../../src/common/database/transaction';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertBoard,
  insertCard,
  insertInvitation,
  insertOrganizationMembership,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  accept,
  actorIn,
  as,
  createdWorkspace,
  episodesOf,
  eventsOf,
  expectAcceptance,
  expectError,
  expectInvitation,
  expectNoSecretLogged,
  fixtureClient,
  giveDerivedToken,
  idleInTransactionPid,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  organizationSnapshot,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  useBarrier,
  useTransactionHooks,
  verifiedAccount,
  WARN,
  workspaceActorIn,
  workspaceEpisodesOf,
  workspaceEventsOf,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const PAST = new Date('2026-11-01T00:00:00.000Z');
const pageOfMine = paginatedEnvelopeSchema(myInvitationSchema);

function issue(sessionToken: string, workspaceId: string, email: string, role = 'MEMBER') {
  return as(sessionToken).post(`/workspaces/${workspaceId}/invitations`).send({ email, role });
}

const cancel = (sessionToken: string, workspaceId: string, invitationId: string) =>
  as(sessionToken).post(`/workspaces/${workspaceId}/invitations/${invitationId}/cancel`);

/**
 * An organization with its creator (an active Organization Owner), a workspace in `status` and,
 * for an ACTIVE one, an effective Workspace Owner who is an organization MEMBER. A pending
 * workspace is created through the API; an ACTIVE one is a fixture, because the API has no route
 * that makes one without the bootstrap.
 */
async function workspaceSetup(status: 'ACTIVE' | 'PENDING_ACTIVATION' = 'ACTIVE') {
  const { owner, organization } = await ownedOrganization();
  const workspaceId =
    status === 'ACTIVE'
      ? await workspaceIn(organization.id, owner.userId, status)
      : (await createdWorkspace(owner.token, organization.id)).id;
  const workspaceOwner =
    status === 'ACTIVE'
      ? await workspaceActorIn(workspaceId, organization.id, 'workspace owner')
      : null;
  return { owner, organization, workspaceId, workspaceOwner };
}

/** As workspaceSetup, with an invitation issued by `inviter` to a new verified account. */
async function invitedToWorkspace(
  role = 'MEMBER',
  inviter: 'workspace owner' | 'organization owner' = 'workspace owner',
) {
  const setup = await workspaceSetup();
  const invitee = await verifiedAccount();
  const issuer = inviter === 'workspace owner' ? setup.workspaceOwner : setup.owner;
  if (issuer === null) throw new Error('No Workspace Owner in a pending workspace.');
  const invitation = expectInvitation(
    await issue(issuer.token, setup.workspaceId, invitee.email, role),
    201,
  );
  return {
    ...setup,
    issuer,
    invitee,
    invitation,
    token: await tokenOfInvitation(invitation.id),
  };
}

interface InvitationState {
  readonly status: string;
  readonly acceptedByUserId: string | null;
  readonly closed: boolean;
}

async function stateOf(invitationId: string): Promise<InvitationState | undefined> {
  const [row] = await testDb().prisma.$queryRaw<InvitationState[]>`
    SELECT status::text AS status, accepted_by_user_id AS "acceptedByUserId",
           closed_at IS NOT NULL AS closed
      FROM invitations WHERE id = ${invitationId}::uuid`;
  return row;
}

const PENDING: InvitationState = { status: 'PENDING', acceptedByUserId: null, closed: false };

interface WorkspaceRow {
  readonly status: string;
  readonly activatedAt: Date | null;
  readonly updatedAt: Date;
}

async function workspaceRow(workspaceId: string): Promise<WorkspaceRow | undefined> {
  const [row] = await testDb().prisma.$queryRaw<WorkspaceRow[]>`
    SELECT status::text AS status, activated_at AS "activatedAt", updated_at AS "updatedAt"
      FROM workspaces WHERE id = ${workspaceId}::uuid`;
  return row;
}

/** The joined_at of a workspace episode. */
async function joinedAtOf(workspaceMembershipId: string): Promise<Date | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ joinedAt: Date }[]>`
    SELECT joined_at AS "joinedAt" FROM workspace_memberships
     WHERE id = ${workspaceMembershipId}::uuid`;
  return row?.joinedAt;
}

/** Whether `pid` holds the tuple lock of a row of `organizations`: it queues on that row. */
async function waitsOnOrganizationRow(pid: number): Promise<boolean> {
  const [row] = await testDb().prisma.$queryRaw<{ waits: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_locks
       WHERE pid = ${pid} AND locktype = 'tuple' AND relation = 'organizations'::regclass
    ) AS waits`;
  return row?.waits === true;
}

/** Every field of a workspace acceptance log line: IDs and an outcome, nothing a user typed. */
const LOG_FIELDS = [
  'event',
  'invitationId',
  'level',
  'msg',
  'organizationId',
  'outcome',
  'pid',
  'requestId',
  'service',
  'time',
  'userId',
  'workspaceId',
].sort();

describe('acceptance by a person outside the organization (D-15, AC-50)', () => {
  it.each(['MEMBER', 'OWNER'])(
    'joins with the %s role: an organization MEMBER episode and a workspace episode, both naming the invitation, and two JOINED events',
    async (role) => {
      const { organization, workspaceId, invitee, invitation, token } =
        await invitedToWorkspace(role);
      const mark = logMark();

      expect(expectAcceptance(await accept(invitee.token, token))).toEqual({
        organizationId: organization.id,
        workspaceId,
        role,
        outcome: 'JOINED',
      });

      const episodes = await episodesOf(organization.id, invitee.userId);
      expect(episodes).toEqual([
        expect.objectContaining({
          role: 'MEMBER',
          status: 'ACTIVE',
          acceptedInvitationId: invitation.id,
          endedAt: null,
        }),
      ]);
      const workspaceEpisodes = await workspaceEpisodesOf(invitee.userId);
      expect(workspaceEpisodes).toEqual([
        expect.objectContaining({
          workspaceId,
          organizationId: organization.id,
          role,
          reviewerEligible: false,
          status: 'ACTIVE',
          endReason: null,
        }),
      ]);
      const [row] = await testDb().prisma.$queryRaw<
        { organizationMembershipId: string; acceptedInvitationId: string }[]
      >`
        SELECT organization_membership_id AS "organizationMembershipId",
               accepted_invitation_id AS "acceptedInvitationId"
          FROM workspace_memberships WHERE id = ${workspaceEpisodes[0]?.id ?? ''}::uuid`;
      expect(row).toEqual({
        organizationMembershipId: episodes[0]?.id,
        acceptedInvitationId: invitation.id,
      });
      expect(await eventsOf(episodes[0]?.id ?? '')).toEqual([
        { eventType: 'JOINED', actorUserId: invitee.userId, invitationId: null },
      ]);
      expect(await workspaceEventsOf(workspaceEpisodes[0]?.id ?? '')).toEqual([
        { eventType: 'JOINED', actorUserId: invitee.userId, invitationId: null },
      ]);
      expect(await stateOf(invitation.id)).toEqual({
        status: 'ACCEPTED',
        acceptedByUserId: invitee.userId,
        closed: false,
      });

      const lines = logged('invitation.accept', mark);
      expect(lines).toHaveLength(1);
      expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
      expect(lines[0]).toMatchObject({
        level: INFO,
        outcome: 'JOINED',
        userId: invitee.userId,
        organizationId: organization.id,
        workspaceId,
        invitationId: invitation.id,
      });
    },
  );

  it('gives a person who left the organization a new organization episode and leaves the ended one as it was', async () => {
    const { organization, workspaceId, invitee, token } = await invitedToWorkspace();
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: invitee.userId,
      role: 'OWNER',
      status: 'ENDED',
      endReason: 'LEFT',
      endedAt: PAST,
    });
    const [ended] = await episodesOf(organization.id, invitee.userId);

    expect(expectAcceptance(await accept(invitee.token, token))).toMatchObject({
      workspaceId,
      outcome: 'JOINED',
    });

    const episodes = await episodesOf(organization.id, invitee.userId);
    expect(episodes).toHaveLength(2);
    expect(episodes[0]).toEqual(ended);
    expect(episodes[1]).toMatchObject({ role: 'MEMBER', status: 'ACTIVE' });
  });
});

describe('acceptance by a member of the organization', () => {
  it.each(['member', 'owner'] as const)(
    'by an active organization %s: one workspace episode under the current organization episode, nothing else',
    async (state) => {
      const { organization, workspaceId, workspaceOwner } = await workspaceSetup();
      const invitee = await actorIn(organization.id, state);
      const invitation = expectInvitation(
        await issue(workspaceOwner?.token ?? '', workspaceId, invitee.email),
        201,
      );
      const organizationBefore = await episodesOf(organization.id, invitee.userId);

      expect(
        expectAcceptance(await accept(invitee.token, await tokenOfInvitation(invitation.id))),
      ).toEqual({
        organizationId: organization.id,
        workspaceId,
        role: 'MEMBER',
        outcome: 'JOINED',
      });

      expect(await episodesOf(organization.id, invitee.userId)).toEqual(organizationBefore);
      expect(await eventsOf(invitee.episodeId ?? '')).toEqual([]);
      const workspaceEpisodes = await workspaceEpisodesOf(invitee.userId);
      expect(workspaceEpisodes).toEqual([
        expect.objectContaining({ workspaceId, role: 'MEMBER', status: 'ACTIVE' }),
      ]);
      expect(await workspaceEventsOf(workspaceEpisodes[0]?.id ?? '')).toHaveLength(1);
    },
  );

  it('answers a DEACTIVATED organization episode with 409 MEMBERSHIP_DEACTIVATED: no row changes, the invitation stays PENDING', async () => {
    const { organization, workspaceId, workspaceOwner } = await workspaceSetup();
    const invitee = await actorIn(organization.id, 'member');
    const invitation = expectInvitation(
      await issue(workspaceOwner?.token ?? '', workspaceId, invitee.email),
      201,
    );
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
      [invitee.episodeId],
    );
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();

    expectError(
      await accept(invitee.token, await tokenOfInvitation(invitation.id)),
      'MEMBERSHIP_DEACTIVATED',
      409,
    );

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await stateOf(invitation.id)).toEqual(PENDING);
    expect(logged('invitation.accept', mark)).toMatchObject([
      { level: WARN, outcome: 'MEMBERSHIP_DEACTIVATED', workspaceId },
    ]);
  });
});

describe('the order of the acceptance checks', () => {
  it('refuses an OWNER invitation to an active workspace MEMBER whose organization episode is DEACTIVATED, before any promotion', async () => {
    const { owner, organization, workspaceId } = await workspaceSetup();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
      [member.episodeId],
    );
    const invitation = expectInvitation(
      await issue(owner.token, workspaceId, member.email, 'OWNER'),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const before = await organizationSnapshot(organization.id);

    expectError(await accept(member.token, token), 'MEMBERSHIP_DEACTIVATED', 409);

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await stateOf(invitation.id)).toEqual(PENDING);
  });

  it('checks the inviter before readmission: a dead inviter and a removed recipient make the invitation INVALIDATED and the answer 400', async () => {
    const { organization, workspaceId, workspaceOwner } = await workspaceSetup();
    const invitee = await actorIn(organization.id, 'member');
    const invitation = expectInvitation(
      await issue(workspaceOwner?.token ?? '', workspaceId, invitee.email),
      201,
    );
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now() WHERE id = $1",
      [invitee.episodeId],
    );
    await fixtureClient().query(
      "UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
      [workspaceOwner?.workspaceEpisodeId],
    );

    expectError(
      await accept(invitee.token, await tokenOfInvitation(invitation.id)),
      'TOKEN_INVALID',
      400,
    );

    expect(await stateOf(invitation.id)).toEqual({
      status: 'INVALIDATED',
      acceptedByUserId: null,
      closed: true,
    });
  });
});

describe('promotion at workspace scope (D-20, V-01)', () => {
  it('promotes an active workspace MEMBER in place: episode, joinedAt and reviewerEligible kept, one PROMOTED_TO_OWNER event, nothing else changed', async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await workspaceSetup();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [member.workspaceEpisodeId],
    );
    // The member's other workspace episode, and assignments as assignee and as reviewer.
    const otherWorkspace = await workspaceIn(organization.id, owner.userId);
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: otherWorkspace,
      organizationId: organization.id,
      userId: member.userId,
      organizationMembershipId: member.episodeId ?? '',
      role: 'MEMBER',
    });
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
    });
    await insertCard(fixtureClient(), {
      boardId,
      assigneeUserId: member.userId,
      createdByUserId: owner.userId,
    });
    await insertCard(fixtureClient(), {
      boardId,
      assigneeUserId: owner.userId,
      reviewerUserId: member.userId,
      createdByUserId: owner.userId,
    });
    const invitation = expectInvitation(
      await issue(workspaceOwner?.token ?? '', workspaceId, member.email, 'OWNER'),
      201,
    );
    const workspaceEpisodes = () =>
      testDb().prisma.$queryRaw<Record<string, unknown>[]>`
        SELECT * FROM workspace_memberships WHERE user_id = ${member.userId}::uuid ORDER BY id`;
    const cards = () =>
      testDb().prisma.$queryRaw<unknown[]>`
        SELECT * FROM cards WHERE board_id = ${boardId}::uuid ORDER BY id`;
    const organizationBefore = await episodesOf(organization.id, member.userId);
    const workspaceBefore = await workspaceEpisodes();
    const cardsBefore = await cards();

    expect(
      expectAcceptance(await accept(member.token, await tokenOfInvitation(invitation.id))),
    ).toEqual({ organizationId: organization.id, workspaceId, role: 'OWNER', outcome: 'PROMOTED' });

    expect(await episodesOf(organization.id, member.userId)).toEqual(organizationBefore);
    expect(await eventsOf(member.episodeId ?? '')).toEqual([]);
    const workspaceAfter = await workspaceEpisodes();
    expect(workspaceAfter).toHaveLength(2);
    for (const [index, before] of workspaceBefore.entries()) {
      const after = workspaceAfter[index] ?? {};
      if (before.id === member.workspaceEpisodeId) {
        expect(after).toEqual({
          ...before,
          role: 'OWNER',
          updated_at: after.updated_at,
        });
        expect(after).toMatchObject({ reviewer_eligible: true, joined_at: before.joined_at });
      } else {
        expect(after).toEqual(before);
      }
    }
    expect(await workspaceEventsOf(member.workspaceEpisodeId ?? '')).toEqual([
      { eventType: 'PROMOTED_TO_OWNER', actorUserId: member.userId, invitationId: invitation.id },
    ]);
    expect(await cards()).toEqual(cardsBefore);
  });

  it.each<[string, 'MEMBER' | 'OWNER', 'ACTIVE' | 'DEACTIVATED', 'MEMBER' | 'OWNER', ErrorCode]>([
    [
      'a DEACTIVATED workspace MEMBER, invited as OWNER: 409 MEMBERSHIP_DEACTIVATED',
      'MEMBER',
      'DEACTIVATED',
      'OWNER',
      'MEMBERSHIP_DEACTIVATED',
    ],
    [
      'a DEACTIVATED workspace OWNER, invited as OWNER: 409 MEMBERSHIP_DEACTIVATED',
      'OWNER',
      'DEACTIVATED',
      'OWNER',
      'MEMBERSHIP_DEACTIVATED',
    ],
    [
      'an active workspace MEMBER, invited as MEMBER: 409 ALREADY_HAS_ROLE',
      'MEMBER',
      'ACTIVE',
      'MEMBER',
      'ALREADY_HAS_ROLE',
    ],
    [
      'an active workspace OWNER, invited as OWNER: 409 ALREADY_HAS_ROLE',
      'OWNER',
      'ACTIVE',
      'OWNER',
      'ALREADY_HAS_ROLE',
    ],
    [
      'an active workspace OWNER, invited as MEMBER: 409 ALREADY_HAS_ROLE',
      'OWNER',
      'ACTIVE',
      'MEMBER',
      'ALREADY_HAS_ROLE',
    ],
  ])('answers %s, and changes nothing', async (_case, heldRole, heldStatus, invitedRole, code) => {
    const { organization, workspaceId, owner } = await workspaceSetup();
    const invitee = await actorIn(organization.id, 'member');
    // Issued while the recipient holds no workspace episode, so the issue checks pass.
    const invitation = expectInvitation(
      await issue(owner.token, workspaceId, invitee.email, invitedRole),
      201,
    );
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId: organization.id,
      userId: invitee.userId,
      organizationMembershipId: invitee.episodeId ?? '',
      role: heldRole,
      status: heldStatus,
      deactivatedAt: heldStatus === 'DEACTIVATED' ? PAST : null,
    });
    const before = await organizationSnapshot(organization.id);

    expectError(await accept(invitee.token, await tokenOfInvitation(invitation.id)), code, 409);

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await stateOf(invitation.id)).toEqual(PENDING);
  });
});

describe('activation of a pending workspace (FR-06, AC-04)', () => {
  it('the first OWNER acceptance sets ACTIVE and activatedAt in the same commit as the episode; a second owner changes neither', async () => {
    const { owner, organization, workspaceId } = await workspaceSetup('PENDING_ACTIVATION');
    const first = await verifiedAccount();
    const second = await verifiedAccount();
    const invitations = [];
    for (const invitee of [first, second]) {
      invitations.push(
        expectInvitation(await issue(owner.token, workspaceId, invitee.email, 'OWNER'), 201),
      );
    }
    const pending = await workspaceRow(workspaceId);
    expect(pending).toMatchObject({ status: 'PENDING_ACTIVATION', activatedAt: null });

    expectAcceptance(await accept(first.token, await tokenOfInvitation(invitations[0]?.id ?? '')));

    const [episode] = await workspaceEpisodesOf(first.userId);
    const activated = await workspaceRow(workspaceId);
    expect(activated?.status).toBe('ACTIVE');
    // A write reads the clock once: equal times mean one transaction.
    expect(activated?.activatedAt).toEqual(await joinedAtOf(episode?.id ?? ''));
    expect(activated?.updatedAt).toEqual(activated?.activatedAt);
    expect(activated?.updatedAt).not.toEqual(pending?.updatedAt);

    expectAcceptance(await accept(second.token, await tokenOfInvitation(invitations[1]?.id ?? '')));

    expect(await workspaceRow(workspaceId)).toEqual(activated);
    // The creator of the workspace holds no workspace episode (FR-06).
    expect(await workspaceEpisodesOf(owner.userId)).toEqual([]);
    expect(
      (await workspaceEpisodesOf(first.userId)).concat(await workspaceEpisodesOf(second.userId)),
    ).toEqual([
      expect.objectContaining({ workspaceId, organizationId: organization.id, role: 'OWNER' }),
      expect.objectContaining({ workspaceId, organizationId: organization.id, role: 'OWNER' }),
    ]);
  });

  it('leaves the workspace pending when the first OWNER acceptance is refused', async () => {
    const { owner, organization, workspaceId } = await workspaceSetup('PENDING_ACTIVATION');
    const invitee = await actorIn(organization.id, 'member');
    const invitation = expectInvitation(
      await issue(owner.token, workspaceId, invitee.email, 'OWNER'),
      201,
    );
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
      [invitee.episodeId],
    );

    expectError(
      await accept(invitee.token, await tokenOfInvitation(invitation.id)),
      'MEMBERSHIP_DEACTIVATED',
      409,
    );

    expect(await workspaceRow(workspaceId)).toMatchObject({
      status: 'PENDING_ACTIVATION',
      activatedAt: null,
    });
  });
});

describe('activation branches that only fixtures reach before B4', () => {
  it('a promotion by an OWNER invitation activates a pending workspace', async () => {
    const { owner, organization, workspaceId } = await workspaceSetup('PENDING_ACTIVATION');
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const invitation = expectInvitation(
      await issue(owner.token, workspaceId, member.email, 'OWNER'),
      201,
    );

    expect(
      expectAcceptance(await accept(member.token, await tokenOfInvitation(invitation.id))),
    ).toMatchObject({ workspaceId, role: 'OWNER', outcome: 'PROMOTED' });

    const activated = await workspaceRow(workspaceId);
    expect(activated?.status).toBe('ACTIVE');
    expect(activated?.activatedAt).not.toBeNull();
  });

  it('a MEMBER acceptance leaves a pending workspace pending', async () => {
    const { owner, organization, workspaceId } = await workspaceSetup('PENDING_ACTIVATION');
    const invitee = await verifiedAccount();
    // A fixture: issue refuses MEMBER invitations into a pending workspace.
    const invitationId = await insertInvitation(fixtureClient(), {
      organizationId: organization.id,
      workspaceId,
      email: invitee.email,
      role: 'MEMBER',
      inviterUserId: owner.userId,
    });

    expect(
      expectAcceptance(await accept(invitee.token, await giveDerivedToken(invitationId))),
    ).toMatchObject({ workspaceId, role: 'MEMBER', outcome: 'JOINED' });

    expect(await workspaceRow(workspaceId)).toMatchObject({
      status: 'PENDING_ACTIVATION',
      activatedAt: null,
    });
  });
});

describe('readmission at acceptance (D-24, AC-53)', () => {
  it("answers a Workspace Owner's invitation issued before the recipient's removal with 403 and leaves it PENDING", async () => {
    const { organization, workspaceId, workspaceOwner } = await workspaceSetup();
    const invitee = await actorIn(organization.id, 'member');
    const invitation = expectInvitation(
      await issue(workspaceOwner?.token ?? '', workspaceId, invitee.email),
      201,
    );
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now() WHERE id = $1",
      [invitee.episodeId],
    );
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();

    expectError(
      await accept(invitee.token, await tokenOfInvitation(invitation.id)),
      'READMISSION_NOT_ALLOWED',
      403,
    );

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await stateOf(invitation.id)).toEqual(PENDING);
    expect(logged('invitation.accept', mark)).toMatchObject([
      { level: WARN, outcome: 'READMISSION_NOT_ALLOWED', workspaceId },
    ]);
  });

  it("accepts an Organization Owner's workspace invitation for a removed person: a new organization episode", async () => {
    const { owner, organization, workspaceId } = await workspaceSetup();
    const invitee = await actorIn(organization.id, 'ended');
    const invitation = expectInvitation(await issue(owner.token, workspaceId, invitee.email), 201);

    expect(
      expectAcceptance(await accept(invitee.token, await tokenOfInvitation(invitation.id))),
    ).toMatchObject({ workspaceId, outcome: 'JOINED' });

    const episodes = await episodesOf(organization.id, invitee.userId);
    expect(episodes.map(({ status, endReason }) => [status, endReason])).toEqual([
      ['ENDED', 'REMOVED'],
      ['ACTIVE', null],
    ]);
  });
});

describe("the inviter's authority checked again (FR-02)", () => {
  it.each<[string, string]>([
    [
      'whose workspace episode is DEACTIVATED',
      "UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
    ],
    [
      'whose organization episode is DEACTIVATED',
      "UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
    ],
  ])(
    'marks the invitation of a Workspace Owner %s INVALIDATED, commits the mark and answers 400',
    async (_case, change) => {
      const { organization, workspaceId, issuer, invitee, invitation, token } =
        await invitedToWorkspace();
      const workspaceIssuer = issuer as Awaited<ReturnType<typeof workspaceActorIn>>;
      await fixtureClient().query(change, [
        change.includes('workspace_memberships')
          ? workspaceIssuer.workspaceEpisodeId
          : workspaceIssuer.episodeId,
      ]);
      const mark = logMark();

      expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);

      expect(await stateOf(invitation.id)).toEqual({
        status: 'INVALIDATED',
        acceptedByUserId: null,
        closed: true,
      });
      expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
      expect(await workspaceEpisodesOf(invitee.userId)).toEqual([]);
      expect(logged('invitation.accept', mark)).toMatchObject([
        { level: WARN, outcome: 'INVALIDATED', workspaceId, invitationId: invitation.id },
      ]);
    },
  );

  it.each([
    ['who came back to this workspace as a MEMBER', 'this'],
    ['who owns another workspace only', 'other'],
  ] as const)(
    'marks the invitation of a Workspace Owner %s INVALIDATED, commits the mark and answers 400',
    async (_case, workspace) => {
      const { owner, organization, workspaceId, issuer, invitee, invitation, token } =
        await invitedToWorkspace();
      const workspaceIssuer = issuer as Awaited<ReturnType<typeof workspaceActorIn>>;
      // A role is never lowered in place: the OWNER episode ends and a new one begins.
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
          WHERE id = $1`,
        [workspaceIssuer.workspaceEpisodeId],
      );
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId:
          workspace === 'this' ? workspaceId : await workspaceIn(organization.id, owner.userId),
        userId: workspaceIssuer.userId,
        organizationMembershipId: workspaceIssuer.episodeId ?? '',
        role: workspace === 'this' ? 'MEMBER' : 'OWNER',
      });

      expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);

      expect(await stateOf(invitation.id)).toEqual({
        status: 'INVALIDATED',
        acceptedByUserId: null,
        closed: true,
      });
      expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
      expect(await workspaceEpisodesOf(invitee.userId)).toEqual([]);
    },
  );

  it('accepts the invitation of a former Workspace Owner who is an active Organization Owner now', async () => {
    const { workspaceId, issuer, invitee, token } = await invitedToWorkspace();
    const workspaceIssuer = issuer as Awaited<ReturnType<typeof workspaceActorIn>>;
    await fixtureClient().query(
      "UPDATE organization_memberships SET role = 'OWNER' WHERE id = $1",
      [workspaceIssuer.episodeId],
    );
    await fixtureClient().query(
      "UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
      [workspaceIssuer.workspaceEpisodeId],
    );

    expect(expectAcceptance(await accept(invitee.token, token))).toMatchObject({ workspaceId });
  });

  it('marks the invitation of an Organization Owner who has lost that role, without a workspace episode, INVALIDATED', async () => {
    const { owner, organization, invitee, invitation, token } = await invitedToWorkspace(
      'MEMBER',
      'organization owner',
    );
    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE organization_id = $1 AND user_id = $2",
      [organization.id, owner.userId],
    );

    expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);

    expect(await stateOf(invitation.id)).toMatchObject({ status: 'INVALIDATED' });
  });

  it('checks the address before the inviter: another account gets 403 and the invitation stays PENDING', async () => {
    const { issuer, invitation, token } = await invitedToWorkspace();
    const workspaceIssuer = issuer as Awaited<ReturnType<typeof workspaceActorIn>>;
    await fixtureClient().query(
      "UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1",
      [workspaceIssuer.workspaceEpisodeId],
    );
    const stranger = await verifiedAccount();

    expectError(await accept(stranger.token, token), 'INVITATION_EMAIL_MISMATCH', 403);

    expect(await stateOf(invitation.id)).toEqual(PENDING);
  });
});

describe('locks and concurrency', () => {
  it('takes the organization row, then the workspace row, then the invitation row', async () => {
    const { organization, workspaceId, invitee, invitation, token } = await invitedToWorkspace();
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === 'invitation.accept') locks.push(event);
      },
    });

    expectAcceptance(await accept(invitee.token, token));

    expect(locks.map(({ level, table, ids, mode }) => ({ level, table, ids, mode }))).toEqual([
      { level: 'organization', table: 'organizations', ids: [organization.id], mode: 'UPDATE' },
      { level: 'workspace', table: 'workspaces', ids: [workspaceId], mode: 'UPDATE' },
      { level: 'entity', table: 'invitations', ids: [invitation.id], mode: 'UPDATE' },
    ]);
  });

  it("reads the inviter's authority under the organization lock: a deactivation committed while the acceptance waits makes it 400 and INVALIDATED", async () => {
    const { organization, issuer, invitee, invitation, token } = await invitedToWorkspace();
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [
        organization.id,
      ]);
      const pending = accept(invitee.token, token).then((response) => response);
      const waiter = await lockWaiterPid();
      const wait = await waitUntilBlocked(testDb().prisma, waiter);
      expect(wait.blockingPids).toEqual([rows[0]?.pid]);
      expect(await waitsOnOrganizationRow(waiter)).toBe(true);
      await holder.query(
        `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
          WHERE id = $1`,
        [(issuer as Awaited<ReturnType<typeof workspaceActorIn>>).episodeId],
      );
      await holder.query('COMMIT');
      expectError(await pending, 'TOKEN_INVALID', 400);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await stateOf(invitation.id)).toMatchObject({ status: 'INVALIDATED', closed: true });
    expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
    expect(await workspaceEpisodesOf(invitee.userId)).toEqual([]);
  });

  it('cancel first, acceptance second: the acceptance waits on the organization row, then answers 400', async () => {
    const { organization, workspaceId, issuer, invitee, invitation, token } =
      await invitedToWorkspace();
    const barrier = useBarrier();
    const cancelling = barrier.checkpoint('cancel holds its locks', 'beforeCommit', {
      label: 'invitation.cancel',
    });

    const first = cancel(issuer.token, workspaceId, invitation.id).then((response) => response);
    await cancelling.reached;
    const second = accept(invitee.token, token).then((response) => response);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
    expect(await waitsOnOrganizationRow(waiter)).toBe(true);
    cancelling.release();

    expectInvitation(await first, 200);
    expectError(await second, 'TOKEN_INVALID', 400);
    expect(await stateOf(invitation.id)).toMatchObject({ status: 'CANCELLED' });
    expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
    expect(await workspaceEpisodesOf(invitee.userId)).toEqual([]);
  });
});

describe('GET /me/invitations', () => {
  it("lists the caller's workspace invitations with the organization's and the workspace's names, beside organization ones", async () => {
    const { owner, organization, workspaceId } = await workspaceSetup();
    const invitee = await verifiedAccount();
    const organizationInvitation = expectInvitation(
      await as(owner.token)
        .post(`/organizations/${organization.id}/invitations`)
        .send({ email: invitee.email, role: 'MEMBER' }),
      201,
    );
    const workspaceInvitation = expectInvitation(
      await issue(owner.token, workspaceId, invitee.email, 'OWNER'),
      201,
    );

    const page = pageOfMine.parse((await as(invitee.token).get('/me/invitations')).body);

    expect(page.data).toEqual([
      {
        id: organizationInvitation.id,
        organization: { id: organization.id, name: organization.name },
        workspace: null,
        role: 'MEMBER',
        expiresAt: organizationInvitation.expiresAt,
        createdAt: organizationInvitation.createdAt,
      },
      {
        id: workspaceInvitation.id,
        organization: { id: organization.id, name: organization.name },
        workspace: workspaceInvitation.workspace,
        role: 'OWNER',
        expiresAt: workspaceInvitation.expiresAt,
        createdAt: workspaceInvitation.createdAt,
      },
    ]);
    expect(workspaceInvitation.workspace?.id).toBe(workspaceId);
  });
});

it('never logs an email address, an organization or workspace name, a token or a cookie', () => {
  expectNoSecretLogged();
});
