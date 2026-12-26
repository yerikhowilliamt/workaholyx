// Workspace membership administration through HTTP on real PostgreSQL: the member list (FR-10),
// remove, deactivate, reactivate and leave at workspace scope (FR-08, FR-09), the answer to every
// caller state (404 without a current episode in reach, 403 for a DEACTIVATED one or a MEMBER),
// the tenant boundary, the last effective Workspace Owner
// (FR-08, AC-03) with two concurrent departures (V-01), independent reactivation through the API
// (AC-26), the pending invitations of an owner whose workspace episode leaves ACTIVE, the locks of
// System Design §4.8.3, the rate limit and the log events.
import {
  paginatedEnvelopeSchema,
  type WorkspaceMember,
  workspaceMemberSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { insertUser, insertWorkspaceMembership } from '../support/fixtures';
import {
  accept,
  account,
  actorIn,
  api,
  as,
  createdWorkspace,
  episodesOf,
  expectAcceptance,
  expectDone,
  expectError,
  expectFields,
  expectInvitation,
  expectLimited,
  expectMember,
  expectNoSecretLogged,
  expectWorkspaceMember,
  fakeEmail,
  fixtureClient,
  idleInTransactionPid,
  INFO,
  invitationsOf,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  organizationSnapshot,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  uniqueName,
  useBarrier,
  useTransactionHooks,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceEventsOf,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

type Command = 'remove' | 'deactivate' | 'reactivate';
const COMMANDS: readonly Command[] = ['remove', 'deactivate', 'reactivate'];

const administer = (token: string, workspaceId: string, membershipId: string, command: Command) =>
  as(token).post(`/workspaces/${workspaceId}/members/${membershipId}/${command}`);

const leave = (token: string, workspaceId: string) =>
  as(token).post(`/workspaces/${workspaceId}/leave`);

const membersPath = (workspaceId: string): string => `/workspaces/${workspaceId}/members`;

const issue = (token: string, workspaceId: string, email: string, role = 'MEMBER') =>
  as(token).post(`/workspaces/${workspaceId}/invitations`).send({ email, role });

/** The state of the subject each command accepts: remove and deactivate an ACTIVE one. */
const SUBJECT_STATE = {
  remove: 'workspace member',
  deactivate: 'workspace member',
  reactivate: 'deactivated in workspace',
} as const;

const RESULT_STATUS = { remove: 'ENDED', deactivate: 'DEACTIVATED', reactivate: 'ACTIVE' } as const;

const DEACTIVATED: readonly WorkspaceActorState[] = [
  'deactivated in workspace',
  'deactivated in organization',
];

const pageOfMembers = paginatedEnvelopeSchema(workspaceMemberSchema);

/** Every field of a workspace membership log line: IDs and an outcome, nothing a user typed. */
const LOG_FIELDS = [
  'event',
  'level',
  'membershipId',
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

/** An organization, its owner (no workspace episode), and an ACTIVE workspace with one owner. */
async function ownedWorkspace() {
  const { owner, organization } = await ownedOrganization();
  const workspaceId = await workspaceIn(organization.id, owner.userId);
  const workspaceOwner = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
  return { owner, organization, workspaceId, workspaceOwner };
}

function episodeOf(actor: WorkspaceActor): string {
  if (actor.workspaceEpisodeId === null) throw new Error('The actor has no workspace episode.');
  return actor.workspaceEpisodeId;
}

function expectPage(response: Response): {
  items: WorkspaceMember[];
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
} {
  expect(response.status).toBe(200);
  const body = pageOfMembers.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return { items: body.data, ...body.meta };
}

interface EpisodeState {
  readonly status: string;
  readonly endReason: string | null;
  readonly deactivatedAt: Date | null;
  readonly endedAt: Date | null;
  readonly joinedAt: Date;
  readonly updatedAt: Date;
}

async function workspaceEpisode(id: string): Promise<EpisodeState> {
  const [row] = await testDb().prisma.$queryRaw<EpisodeState[]>`
    SELECT status::text AS status, end_reason::text AS "endReason",
           deactivated_at AS "deactivatedAt", ended_at AS "endedAt", joined_at AS "joinedAt",
           updated_at AS "updatedAt"
      FROM workspace_memberships WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No such workspace episode.');
  return row;
}

/** The IDs of the workspace's effective owner episodes: both episodes ACTIVE. */
async function effectiveOwners(workspaceId: string): Promise<string[]> {
  const rows = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT w.id FROM workspace_memberships w
      JOIN organization_memberships o ON o.id = w.organization_membership_id
     WHERE w.workspace_id = ${workspaceId}::uuid AND w.status = 'ACTIVE' AND w.role = 'OWNER'
       AND o.status = 'ACTIVE'
     ORDER BY w.id`;
  return rows.map((row) => row.id);
}

/** Gives an existing organization episode a workspace episode, as a fixture. */
function joinWorkspace(
  workspaceId: string,
  organizationId: string,
  actor: { userId: string; episodeId: string | null },
  role: 'OWNER' | 'MEMBER',
): Promise<string> {
  if (actor.episodeId === null) throw new Error('The actor has no organization episode.');
  return insertWorkspaceMembership(fixtureClient(), {
    workspaceId,
    organizationId,
    userId: actor.userId,
    organizationMembershipId: actor.episodeId,
    role,
    status: 'ACTIVE',
  });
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

describe('who may read and administer the workspace, and the answer for every other caller', () => {
  // A current workspace episode that is DEACTIVATED, or whose role is not enough, answers 403; any
  // other refused caller has no current workspace episode and answers 404.
  const answerOf = (state: WorkspaceActorState, allowed: readonly WorkspaceActorState[]) =>
    allowed.includes(state)
      ? 'allowed'
      : [...DEACTIVATED, 'workspace member'].includes(state)
        ? 403
        : 404;

  it.each(WORKSPACE_ACTOR_STATES)('list the members as %s', async (state) => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const actor = await workspaceActorIn(workspaceId, organization.id, state);

    const response = await as(actor.token).get(membersPath(workspaceId));

    const answer = answerOf(state, ['workspace member', 'workspace owner', 'organization owner']);
    if (answer === 'allowed') {
      const ids = expectPage(response).items.map((item) => item.id);
      expect(ids).toContain(workspaceOwner.workspaceEpisodeId);
    } else if (answer === 403) {
      expectError(response, 'FORBIDDEN', 403);
    } else {
      expectError(response, 'NOT_FOUND', 404);
    }
  });

  const cells = COMMANDS.flatMap((command) =>
    WORKSPACE_ACTOR_STATES.map((state) => [command, state] as const),
  );

  it.each(cells)('%s another member as %s', async (command, state) => {
    const { organization, workspaceId } = await ownedWorkspace();
    const subject = await workspaceActorIn(workspaceId, organization.id, SUBJECT_STATE[command]);
    const actor = await workspaceActorIn(workspaceId, organization.id, state);
    const before = await organizationSnapshot(organization.id);

    const response = await administer(actor.token, workspaceId, episodeOf(subject), command);

    const answer = answerOf(state, ['workspace owner', 'organization owner']);
    if (answer === 'allowed') {
      expect(expectWorkspaceMember(response)).toMatchObject({
        id: subject.workspaceEpisodeId,
        status: RESULT_STATUS[command],
      });
      return;
    }
    if (answer === 403) expectError(response, 'FORBIDDEN', 403);
    else expectError(response, 'NOT_FOUND', 404);
    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it.each(WORKSPACE_ACTOR_STATES)('leave as %s', async (state) => {
    const { organization, workspaceId } = await ownedWorkspace();
    const actor = await workspaceActorIn(workspaceId, organization.id, state);
    const before = await organizationSnapshot(organization.id);

    const response = await leave(actor.token, workspaceId);

    // The setup's owner stays, so a leaving owner is not the last one.
    const answer = answerOf(state, ['workspace member', 'workspace owner']);
    if (answer === 'allowed') {
      expectDone(response, 204);
      expect(await workspaceEpisode(episodeOf(actor))).toMatchObject({
        status: 'ENDED',
        endReason: 'LEFT',
      });
      return;
    }
    if (answer === 403) expectError(response, 'FORBIDDEN', 403);
    else expectError(response, 'NOT_FOUND', 404);
    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it.each(COMMANDS)(
    "%s on the actor's own episode answers 403 and changes nothing, for a Workspace Owner and an Organization Owner",
    async (command) => {
      const { organization, workspaceId } = await ownedWorkspace();
      await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
      const self = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
      const organizationOwner = await actorIn(organization.id, 'owner');
      const ownEpisode = await joinWorkspace(
        workspaceId,
        organization.id,
        organizationOwner,
        'OWNER',
      );
      if (command === 'reactivate') {
        await fixtureClient().query(
          `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now(),
                  updated_at = now() WHERE id = ANY($1::uuid[])`,
          [[episodeOf(self), ownEpisode]],
        );
      }
      const before = await organizationSnapshot(organization.id);

      // Both answers are 403 for every command. For reactivate both own episodes are DEACTIVATED, so
      // the Workspace Owner is refused for its status as well; that the Organization Owner's
      // authority survives such an episode is proven in "an active Organization Owner whose own
      // workspace episode is DEACTIVATED".
      expectError(
        await administer(self.token, workspaceId, episodeOf(self), command),
        'FORBIDDEN',
        403,
      );
      expectError(
        await administer(organizationOwner.token, workspaceId, ownEpisode, command),
        'FORBIDDEN',
        403,
      );

      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );
});

describe('the tenant boundary', () => {
  it('a workspace of another organization, and an unknown workspace, answer 404 to every route', async () => {
    const { owner } = await ownedWorkspace();
    const other = await ownedWorkspace();
    const member = await workspaceActorIn(
      other.workspaceId,
      other.organization.id,
      'workspace member',
    );
    const before = await organizationSnapshot(other.organization.id);

    for (const workspaceId of [other.workspaceId, uuidv7()]) {
      expectError(await as(owner.token).get(membersPath(workspaceId)), 'NOT_FOUND', 404);
      for (const command of COMMANDS) {
        expectError(
          await administer(owner.token, workspaceId, episodeOf(member), command),
          'NOT_FOUND',
          404,
        );
      }
      expectError(await leave(owner.token, workspaceId), 'NOT_FOUND', 404);
    }

    expect(await organizationSnapshot(other.organization.id)).toEqual(before);
  });

  it.each(COMMANDS)(
    '%s of a membership of another workspace, an organization episode or an unknown ID answers 404',
    async (command) => {
      const { owner, organization, workspaceId } = await ownedWorkspace();
      const secondWorkspace = await workspaceIn(organization.id, owner.userId);
      const elsewhere = await workspaceActorIn(
        secondWorkspace,
        organization.id,
        SUBJECT_STATE[command],
      );
      const before = await organizationSnapshot(organization.id);

      for (const id of [episodeOf(elsewhere), elsewhere.episodeId ?? '', uuidv7()]) {
        expectError(await administer(owner.token, workspaceId, id, command), 'NOT_FOUND', 404);
      }

      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );
});

describe('the member list', () => {
  it("holds this workspace's current episodes only, in join order, without an email address", async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const suspended = await workspaceActorIn(
      workspaceId,
      organization.id,
      'deactivated in organization',
    );
    const deactivated = await workspaceActorIn(
      workspaceId,
      organization.id,
      'deactivated in workspace',
    );
    await workspaceActorIn(workspaceId, organization.id, 'ended in workspace');
    await workspaceActorIn(workspaceId, organization.id, 'other workspace owner');

    const page = expectPage(await as(member.token).get(membersPath(workspaceId)));

    expect(page).toMatchObject({ hasMore: false, nextCursor: null, limit: 50 });
    expect(page.items.map((item) => item.id)).toEqual([
      workspaceOwner.workspaceEpisodeId,
      member.workspaceEpisodeId,
      suspended.workspaceEpisodeId,
      deactivated.workspaceEpisodeId,
    ]);
    const [, , suspendedItem, deactivatedItem] = page.items;
    expect(suspendedItem).toMatchObject({
      userId: suspended.userId,
      role: 'OWNER',
      status: 'ACTIVE',
      organizationStatus: 'DEACTIVATED',
      deactivatedAt: null,
    });
    expect(deactivatedItem).toMatchObject({ status: 'DEACTIVATED', organizationStatus: 'ACTIVE' });
    expect(deactivatedItem?.deactivatedAt).toEqual(expect.any(String));
    expect(JSON.stringify(page.items)).not.toContain(member.email);
    // An Organization Owner reads it without a workspace episode (FR-10).
    expect(expectPage(await as(owner.token).get(membersPath(workspaceId))).items).toHaveLength(4);
  });

  it('pages with a cursor and refuses a cursor of another workspace or a malformed query', async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const members = [
      await workspaceActorIn(workspaceId, organization.id, 'workspace member'),
      await workspaceActorIn(workspaceId, organization.id, 'workspace member'),
    ];
    const path = membersPath(workspaceId);

    const first = expectPage(await as(owner.token).get(path).query({ limit: '2' }));
    expect(first).toMatchObject({ hasMore: true, nextCursor: members[0]?.workspaceEpisodeId });
    expect(first.items.map((item) => item.id)).toEqual([
      workspaceOwner.workspaceEpisodeId,
      members[0]?.workspaceEpisodeId,
    ]);
    // The episode behind the cursor ends between two pages: the next page still follows it.
    expectWorkspaceMember(
      await administer(owner.token, workspaceId, first.nextCursor ?? '', 'remove'),
    );
    const last = expectPage(
      await as(owner.token)
        .get(path)
        .query({ limit: '2', cursor: first.nextCursor ?? '' }),
    );
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    expect(last.items.map((item) => item.id)).toEqual([members[1]?.workspaceEpisodeId]);

    const elsewhere = await workspaceActorIn(
      await workspaceIn(organization.id, owner.userId),
      organization.id,
      'workspace member',
    );
    expectFields(
      await as(owner.token)
        .get(path)
        .query({ cursor: episodeOf(elsewhere) }),
      ['query.cursor'],
    );
    expectFields(await as(owner.token).get(path).query({ limit: '0' }), ['query.limit']);
    expectFields(await as(owner.token).get(path).query({ order: 'name' }), ['query.order']);
  });
});

describe('remove and leave', () => {
  it('remove ends the workspace episode as REMOVED with one event and keeps the organization episode ACTIVE', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const [organizationEpisode] = await episodesOf(organization.id, member.userId);
    const mark = logMark();

    const removed = expectWorkspaceMember(
      await administer(workspaceOwner.token, workspaceId, episodeOf(member), 'remove'),
    );

    const episode = await workspaceEpisode(episodeOf(member));
    expect(episode).toMatchObject({ status: 'ENDED', endReason: 'REMOVED', deactivatedAt: null });
    expect(removed).toEqual({
      id: member.workspaceEpisodeId,
      userId: member.userId,
      name: expect.any(String) as string,
      role: 'MEMBER',
      status: 'ENDED',
      organizationStatus: 'ACTIVE',
      reviewerEligible: false,
      joinedAt: episode.joinedAt.toISOString(),
      deactivatedAt: null,
      endedAt: episode.endedAt?.toISOString(),
    });
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([
      { eventType: 'REMOVED', actorUserId: workspaceOwner.userId, invitationId: null },
    ]);
    expect(await episodesOf(organization.id, member.userId)).toEqual([organizationEpisode]);
    expect(organizationEpisode?.status).toBe('ACTIVE');
    expectError(await as(member.token).get(membersPath(workspaceId)), 'NOT_FOUND', 404);

    const lines = logged('membership.remove', mark);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
    expect(lines[0]).toMatchObject({
      level: INFO,
      outcome: 'OK',
      userId: workspaceOwner.userId,
      organizationId: organization.id,
      workspaceId,
      membershipId: member.workspaceEpisodeId,
    });
  });

  it('removes a DEACTIVATED member', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'deactivated in workspace');

    expect(
      expectWorkspaceMember(
        await administer(owner.token, workspaceId, episodeOf(member), 'remove'),
      ),
    ).toMatchObject({ status: 'ENDED', deactivatedAt: expect.any(String) as string });
  });

  it("leave ends the caller's episode as LEFT with the caller as actor; a second leave answers 404", async () => {
    const { organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const [organizationEpisode] = await episodesOf(organization.id, member.userId);
    const mark = logMark();

    expectDone(await leave(member.token, workspaceId), 204);

    expect(await workspaceEpisode(episodeOf(member))).toMatchObject({
      status: 'ENDED',
      endReason: 'LEFT',
      endedAt: expect.any(Date) as Date,
    });
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([
      { eventType: 'LEFT', actorUserId: member.userId, invitationId: null },
    ]);
    expect(await episodesOf(organization.id, member.userId)).toEqual([organizationEpisode]);
    const lines = logged('membership.leave', mark);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
    expect(lines[0]).toMatchObject({
      level: INFO,
      outcome: 'OK',
      userId: member.userId,
      organizationId: organization.id,
      workspaceId,
      membershipId: member.workspaceEpisodeId,
    });

    const again = logMark();
    expectError(await leave(member.token, workspaceId), 'NOT_FOUND', 404);
    expect(logged('membership.leave', again)).toEqual([
      expect.objectContaining({ level: WARN, outcome: 'NOT_FOUND', workspaceId }),
    ]);
  });

  it('return after a removal needs a new invitation; the old episode stays ENDED', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    expectWorkspaceMember(
      await administer(workspaceOwner.token, workspaceId, episodeOf(member), 'remove'),
    );

    expectError(
      await administer(workspaceOwner.token, workspaceId, episodeOf(member), 'reactivate'),
      'NOT_FOUND',
      404,
    );
    const invitation = expectInvitation(
      await issue(workspaceOwner.token, workspaceId, member.email),
      201,
    );
    expect(
      expectAcceptance(await accept(member.token, await tokenOfInvitation(invitation.id))),
    ).toMatchObject({ workspaceId, outcome: 'JOINED' });

    const rows = await testDb().prisma.$queryRaw<{ id: string; status: string }[]>`
      SELECT id, status::text AS status FROM workspace_memberships
       WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${member.userId}::uuid
       ORDER BY created_at, id`;
    expect(rows).toEqual([
      { id: member.workspaceEpisodeId, status: 'ENDED' },
      { id: expect.any(String) as string, status: 'ACTIVE' },
    ]);
    expect(rows[1]?.id).not.toBe(member.workspaceEpisodeId);
  });
});

describe('deactivate and reactivate', () => {
  it('deactivate suspends access with one event; reactivate restores it without an invitation', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const invitationsBefore = await invitationsOf(organization.id);
    const before = await workspaceEpisode(episodeOf(member));

    const deactivated = expectWorkspaceMember(
      await administer(owner.token, workspaceId, episodeOf(member), 'deactivate'),
    );
    const suspended = await workspaceEpisode(episodeOf(member));
    expect(suspended.status).toBe('DEACTIVATED');
    expect(deactivated).toMatchObject({
      status: 'DEACTIVATED',
      deactivatedAt: suspended.deactivatedAt?.toISOString(),
      endedAt: null,
    });
    expect(suspended.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expectError(await as(member.token).get(membersPath(workspaceId)), 'FORBIDDEN', 403);
    expectError(await leave(member.token, workspaceId), 'FORBIDDEN', 403);

    expect(
      expectWorkspaceMember(
        await administer(owner.token, workspaceId, episodeOf(member), 'reactivate'),
      ),
    ).toMatchObject({ status: 'ACTIVE', deactivatedAt: null });
    const restored = await workspaceEpisode(episodeOf(member));
    expect(restored).toMatchObject({ status: 'ACTIVE', deactivatedAt: null });
    expect(restored.updatedAt.getTime()).toBeGreaterThan(suspended.updatedAt.getTime());
    expectPage(await as(member.token).get(membersPath(workspaceId)));
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([
      { eventType: 'DEACTIVATED', actorUserId: owner.userId, invitationId: null },
      { eventType: 'REACTIVATED', actorUserId: owner.userId, invitationId: null },
    ]);
    expect(await invitationsOf(organization.id)).toEqual(invitationsBefore);
    expect(await episodesOf(organization.id, member.userId)).toMatchObject([{ status: 'ACTIVE' }]);
  });

  it('reactivates a workspace episode while the organization episode is DEACTIVATED, which stays so', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    expectWorkspaceMember(
      await administer(owner.token, workspaceId, episodeOf(member), 'deactivate'),
    );
    expectMember(
      await as(owner.token).post(
        `/organizations/${organization.id}/members/${member.episodeId ?? ''}/deactivate`,
      ),
    );

    expect(
      expectWorkspaceMember(
        await administer(owner.token, workspaceId, episodeOf(member), 'reactivate'),
      ),
    ).toMatchObject({ status: 'ACTIVE', organizationStatus: 'DEACTIVATED' });
    expectError(await as(member.token).get(membersPath(workspaceId)), 'FORBIDDEN', 403);
  });

  it.each([
    ['deactivate', 'deactivated in workspace'],
    ['reactivate', 'workspace member'],
  ] as const)(
    '%s of an episode already in the target state answers 409 MEMBERSHIP_STATE_CONFLICT',
    async (command, state) => {
      const { owner, organization, workspaceId } = await ownedWorkspace();
      const member = await workspaceActorIn(workspaceId, organization.id, state);
      const before = await organizationSnapshot(organization.id);

      expectError(
        await administer(owner.token, workspaceId, episodeOf(member), command),
        'MEMBERSHIP_STATE_CONFLICT',
        409,
      );
      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );

  it.each(COMMANDS)('%s of an ENDED episode answers 404 and changes nothing', async (command) => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    expectDone(await leave(member.token, workspaceId), 204);
    const before = await organizationSnapshot(organization.id);

    expectError(
      await administer(owner.token, workspaceId, episodeOf(member), command),
      'NOT_FOUND',
      404,
    );
    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it('an organization reactivation keeps a workspace deactivation and a workspace removal (AC-26)', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const removedFrom = await workspaceIn(organization.id, owner.userId);
    const activeIn = await workspaceIn(organization.id, owner.userId);
    const removedEpisode = await joinWorkspace(removedFrom, organization.id, member, 'MEMBER');
    const activeEpisode = await joinWorkspace(activeIn, organization.id, member, 'MEMBER');
    expectWorkspaceMember(
      await administer(owner.token, workspaceId, episodeOf(member), 'deactivate'),
    );
    expectWorkspaceMember(await administer(owner.token, removedFrom, removedEpisode, 'remove'));
    const organizationMember = `/organizations/${organization.id}/members/${member.episodeId ?? ''}`;

    expectMember(await as(owner.token).post(`${organizationMember}/deactivate`));
    expectError(await as(member.token).get(membersPath(activeIn)), 'FORBIDDEN', 403);
    expectMember(await as(owner.token).post(`${organizationMember}/reactivate`));

    expect(await workspaceEpisode(episodeOf(member))).toMatchObject({ status: 'DEACTIVATED' });
    expect(await workspaceEpisode(removedEpisode)).toMatchObject({ status: 'ENDED' });
    expect(await workspaceEpisode(activeEpisode)).toMatchObject({ status: 'ACTIVE' });
    expectError(await as(member.token).get(membersPath(workspaceId)), 'FORBIDDEN', 403);
    expectError(await as(member.token).get(membersPath(removedFrom)), 'NOT_FOUND', 404);
    expectPage(await as(member.token).get(membersPath(activeIn)));
  });
});

describe('the last effective Workspace Owner', () => {
  /** Each way the only effective owner could stop being one, by whom. */
  const departures = [
    ['the owner leaves', 'leave'],
    ['an Organization Owner removes them', 'remove'],
    ['an Organization Owner deactivates them', 'deactivate'],
    ['an Organization Owner who is a workspace member removes them', 'remove by member'],
  ] as const;

  /** The request of one departure, with its actor prepared first. */
  async function departure(
    how: (typeof departures)[number][1],
    setup: Awaited<ReturnType<typeof ownedWorkspace>>,
  ): Promise<() => Promise<Response>> {
    const { owner, organization, workspaceId, workspaceOwner } = setup;
    if (how === 'leave') return () => leave(workspaceOwner.token, workspaceId);
    if (how === 'remove by member') {
      const organizationOwner = await actorIn(organization.id, 'owner');
      await joinWorkspace(workspaceId, organization.id, organizationOwner, 'MEMBER');
      return () =>
        administer(organizationOwner.token, workspaceId, episodeOf(workspaceOwner), 'remove');
    }
    return () => administer(owner.token, workspaceId, episodeOf(workspaceOwner), how);
  }

  it.each(departures)('409 LAST_OWNER when %s, and no row changes', async (_, how) => {
    const setup = await ownedWorkspace();
    const { organization, workspaceId, workspaceOwner } = setup;
    const request = await departure(how, setup);
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();

    expectError(await request(), 'LAST_OWNER', 409);

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await effectiveOwners(workspaceId)).toEqual([workspaceOwner.workspaceEpisodeId]);
    const event = `membership.${how === 'remove by member' ? 'remove' : how}`;
    expect(logged(event, mark)).toEqual([
      expect.objectContaining({
        level: WARN,
        outcome: 'LAST_OWNER',
        organizationId: organization.id,
        workspaceId,
        membershipId: workspaceOwner.workspaceEpisodeId,
      }),
    ]);
  });

  /** Owners that do not count: none of them lifts the protection. */
  const nonOwners = [
    ['a pending OWNER invitation', 'invitation'],
    ['a DEACTIVATED owner', 'deactivated in workspace'],
    ['an owner whose organization episode is DEACTIVATED', 'deactivated in organization'],
  ] as const;

  it.each(nonOwners)('%s does not lift it', async (_, kind) => {
    const setup = await ownedWorkspace();
    const { owner, organization, workspaceId, workspaceOwner } = setup;
    if (kind === 'invitation') {
      expectInvitation(await issue(owner.token, workspaceId, fakeEmail(), 'OWNER'), 201);
    } else {
      await workspaceActorIn(workspaceId, organization.id, kind);
    }
    const before = await organizationSnapshot(organization.id);

    expectError(await leave(workspaceOwner.token, workspaceId), 'LAST_OWNER', 409);
    for (const command of ['remove', 'deactivate'] as const) {
      expectError(
        await administer(owner.token, workspaceId, episodeOf(workspaceOwner), command),
        'LAST_OWNER',
        409,
      );
    }
    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it('with a second effective owner each command succeeds, and the second is then the last', async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const second = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');

    expectWorkspaceMember(
      await administer(owner.token, workspaceId, episodeOf(workspaceOwner), 'deactivate'),
    );
    expectWorkspaceMember(
      await administer(second.token, workspaceId, episodeOf(workspaceOwner), 'reactivate'),
    );
    expectWorkspaceMember(
      await administer(second.token, workspaceId, episodeOf(workspaceOwner), 'remove'),
    );

    expect(await effectiveOwners(workspaceId)).toEqual([second.workspaceEpisodeId]);
    expectError(await leave(second.token, workspaceId), 'LAST_OWNER', 409);
  });

  it.each(['leave', 'remove', 'deactivate'] as const)(
    'a PENDING_ACTIVATION workspace is exempt: %s of its only owner succeeds',
    async (how) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = (await createdWorkspace(owner.token, organization.id)).id;
      const only = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');

      if (how === 'leave') expectDone(await leave(only.token, workspaceId), 204);
      else expectWorkspaceMember(await administer(owner.token, workspaceId, episodeOf(only), how));

      expect(await effectiveOwners(workspaceId)).toEqual([]);
    },
  );

  it('a workspace departure checks the workspace only: the only Organization Owner leaves a workspace that keeps an owner', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const ownEpisode = await joinWorkspace(
      workspaceId,
      organization.id,
      { userId: owner.userId, episodeId: organization.membership.id },
      'OWNER',
    );

    expectDone(await leave(owner.token, workspaceId), 204);

    expect(await workspaceEpisode(ownEpisode)).toMatchObject({
      status: 'ENDED',
      endReason: 'LEFT',
    });
    expect(await episodesOf(organization.id, owner.userId)).toMatchObject([
      { status: 'ACTIVE', role: 'OWNER' },
    ]);
  });
});

describe('the last owner under concurrency', () => {
  it('two owners leave at once: the second waits on the organization row, then one 204, one 409, one effective owner', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const second = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
    const barrier = useBarrier();
    const leaving = barrier.checkpoint('first departure holds its locks', 'beforeCommit', {
      label: 'membership.leave',
      attempt: 1,
    });

    const first = leave(workspaceOwner.token, workspaceId).then((response) => response);
    await leaving.reached;
    const other = leave(second.token, workspaceId).then((response) => response);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
    expect(await waitsOnOrganizationRow(waiter)).toBe(true);
    leaving.release();

    expectDone(await first, 204);
    expectError(await other, 'LAST_OWNER', 409);
    expect(await effectiveOwners(workspaceId)).toEqual([second.workspaceEpisodeId]);
  });
});

describe('the pending invitations of an owner whose workspace episode leaves ACTIVE', () => {
  /**
   * Two Workspace Owners, neither an Organization Owner. The first issued two pending invitations
   * in this workspace and one in a second workspace it also owns; the second Workspace Owner and
   * the Organization Owner issued one each in this workspace, and the Organization Owner one at
   * organization scope.
   */
  async function issued() {
    const setup = await ownedWorkspace();
    const { owner, organization, workspaceId, workspaceOwner } = setup;
    const second = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
    const otherWorkspace = await workspaceIn(organization.id, owner.userId);
    await joinWorkspace(otherWorkspace, organization.id, workspaceOwner, 'OWNER');
    const id = async (response: Promise<Response>) => expectInvitation(await response, 201).id;
    const lost = [
      await id(issue(workspaceOwner.token, workspaceId, fakeEmail())),
      await id(issue(workspaceOwner.token, workspaceId, fakeEmail(), 'OWNER')),
    ];
    const kept = [
      await id(issue(workspaceOwner.token, otherWorkspace, fakeEmail())),
      await id(issue(second.token, workspaceId, fakeEmail())),
      await id(issue(owner.token, workspaceId, fakeEmail())),
      await id(
        as(owner.token)
          .post(`/organizations/${organization.id}/invitations`)
          .send({ email: fakeEmail(), role: 'MEMBER' }),
      ),
    ];
    return { ...setup, lost, kept };
  }

  async function statuses(organizationId: string, ids: string[]) {
    const rows = await invitationsOf(organizationId);
    return ids.map((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      return { status: row?.status, closed: row?.closed };
    });
  }

  it.each(['remove', 'deactivate', 'leave'] as const)(
    "after %s, only that owner's pending invitations of this workspace are INVALIDATED",
    async (how) => {
      const { owner, organization, workspaceId, workspaceOwner, lost, kept } = await issued();

      if (how === 'leave') expectDone(await leave(workspaceOwner.token, workspaceId), 204);
      else {
        expectWorkspaceMember(
          await administer(owner.token, workspaceId, episodeOf(workspaceOwner), how),
        );
      }

      expect(await statuses(organization.id, lost)).toEqual(
        lost.map(() => ({ status: 'INVALIDATED', closed: true })),
      );
      expect(await statuses(organization.id, kept)).toEqual(
        kept.map(() => ({ status: 'PENDING', closed: false })),
      );
    },
  );

  it('a reactivation restores none of them', async () => {
    const { owner, organization, workspaceId, workspaceOwner, lost } = await issued();
    expectWorkspaceMember(
      await administer(owner.token, workspaceId, episodeOf(workspaceOwner), 'deactivate'),
    );

    expectWorkspaceMember(
      await administer(owner.token, workspaceId, episodeOf(workspaceOwner), 'reactivate'),
    );

    expect(await statuses(organization.id, lost)).toEqual(
      lost.map(() => ({ status: 'INVALIDATED', closed: true })),
    );
  });

  it.each(['remove', 'deactivate', 'leave'] as const)(
    'after %s, an owner who is also an active Organization Owner keeps theirs',
    async (how) => {
      const { owner, organization, workspaceId } = await ownedWorkspace();
      const organizationOwner = await actorIn(organization.id, 'owner');
      const ownEpisode = await joinWorkspace(
        workspaceId,
        organization.id,
        organizationOwner,
        'OWNER',
      );
      const invitation = expectInvitation(
        await issue(organizationOwner.token, workspaceId, fakeEmail()),
        201,
      );

      if (how === 'leave') expectDone(await leave(organizationOwner.token, workspaceId), 204);
      else expectWorkspaceMember(await administer(owner.token, workspaceId, ownEpisode, how));

      expect(await statuses(organization.id, [invitation.id])).toEqual([
        { status: 'PENDING', closed: false },
      ]);
    },
  );
});

describe('locks', () => {
  it('every command takes the organization row, then the workspace row, then the episode row', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const leaver = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label.startsWith('membership.')) locks.push(event);
      },
    });
    const expected = (label: string, episodeId: string) => [
      [
        label,
        { level: 'organization', table: 'organizations', ids: [organization.id], mode: 'UPDATE' },
      ],
      [label, { level: 'workspace', table: 'workspaces', ids: [workspaceId], mode: 'UPDATE' }],
      [
        label,
        { level: 'entity', table: 'workspace_memberships', ids: [episodeId], mode: 'UPDATE' },
      ],
    ];

    for (const command of ['deactivate', 'reactivate', 'remove'] as const) {
      expectWorkspaceMember(await administer(owner.token, workspaceId, episodeOf(member), command));
    }
    expectDone(await leave(leaver.token, workspaceId), 204);

    expect(
      locks.map(({ label, level, table, ids, mode }) => [label, { level, table, ids, mode }]),
    ).toEqual([
      ...expected('membership.deactivate', episodeOf(member)),
      ...expected('membership.reactivate', episodeOf(member)),
      ...expected('membership.remove', episodeOf(member)),
      ...expected('membership.leave', episodeOf(leaver)),
    ]);
  });
});

describe('validation, session and verification', () => {
  it('malformed IDs answer 400 with their field paths', async () => {
    const { owner, workspaceId, workspaceOwner } = await ownedWorkspace();
    for (const command of COMMANDS) {
      expectFields(await administer(owner.token, workspaceId, 'not-an-id', command), [
        'params.membershipId',
      ]);
      expectFields(await administer(owner.token, 'not-an-id', episodeOf(workspaceOwner), command), [
        'params.workspaceId',
      ]);
    }
    expectFields(await leave(owner.token, 'not-an-id'), ['params.workspaceId']);
    expectFields(await as(owner.token).get(membersPath('not-an-id')), ['params.workspaceId']);
  });

  it('every route answers 401 without a session and 403 EMAIL_NOT_VERIFIED while unverified', async () => {
    const { organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const unverified = await account();
    const posts = [
      ...COMMANDS.map(
        (command) => `/workspaces/${workspaceId}/members/${episodeOf(member)}/${command}`,
      ),
      `/workspaces/${workspaceId}/leave`,
    ];
    const before = await organizationSnapshot(organization.id);

    for (const path of posts) {
      expectError(await api().post(path), 'UNAUTHENTICATED', 401);
      expectError(await as(unverified.token).post(path), 'EMAIL_NOT_VERIFIED', 403);
    }
    expectError(await api().get(membersPath(workspaceId)), 'UNAUTHENTICATED', 401);
    expectError(
      await as(unverified.token).get(membersPath(workspaceId)),
      'EMAIL_NOT_VERIFIED',
      403,
    );

    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it('the four commands count with every other governance write: 429 after 120, nothing changed', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    for (let attempt = 0; attempt < 120; attempt += 1) {
      expect(
        (
          await as(owner.token)
            .patch(`/organizations/${organization.id}`)
            .send({ name: uniqueName() })
        ).status,
      ).toBe(200);
    }
    const before = await organizationSnapshot(organization.id);

    for (const command of COMMANDS) {
      expectLimited(await administer(owner.token, workspaceId, episodeOf(member), command), 3600);
    }
    expectLimited(await leave(owner.token, workspaceId), 3600);
    expectPage(await as(owner.token).get(membersPath(workspaceId)));

    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });
});

describe('an active Organization Owner whose own workspace episode is DEACTIVATED', () => {
  it.each(['MEMBER', 'OWNER'] as const)(
    'with a %s episode reads the list and administers other members, and cannot leave',
    async (role) => {
      const { organization, workspaceId } = await ownedWorkspace();
      const organizationOwner = await actorIn(organization.id, 'owner');
      const ownEpisode = await joinWorkspace(workspaceId, organization.id, organizationOwner, role);
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now(),
                updated_at = now() WHERE id = $1`,
        [ownEpisode],
      );
      const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

      expect(
        expectPage(await as(organizationOwner.token).get(membersPath(workspaceId))).items.map(
          (item) => item.id,
        ),
      ).toContain(ownEpisode);
      for (const command of ['deactivate', 'reactivate', 'remove'] as const) {
        expect(
          expectWorkspaceMember(
            await administer(organizationOwner.token, workspaceId, episodeOf(member), command),
          ),
        ).toMatchObject({ status: RESULT_STATUS[command] });
      }
      expectError(await leave(organizationOwner.token, workspaceId), 'FORBIDDEN', 403);
      expect(await workspaceEpisode(ownEpisode)).toMatchObject({ status: 'DEACTIVATED' });
    },
  );
});

describe('authority and the target are read under the locks', () => {
  /**
   * Holds the organization row in a raw transaction, sends `request`, shows it waiting on that
   * row, runs `change` in the holding transaction and commits it: the command then reads the
   * changed rows.
   */
  async function whileWaiting(
    organizationId: string,
    request: () => Promise<Response>,
    change: (holder: Awaited<ReturnType<typeof openClient>>) => Promise<unknown>,
  ): Promise<Response> {
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      const pending = request().then((response) => response);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
      await change(holder);
      await holder.query('COMMIT');
      return await pending;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  }

  const deactivateEpisode = (id: string) => (holder: Awaited<ReturnType<typeof openClient>>) =>
    holder.query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now(),
              updated_at = now() WHERE id = $1`,
      [id],
    );

  it('a Workspace Owner deactivated while the command waits answers 403 and changes nothing', async () => {
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

    const response = await whileWaiting(
      organization.id,
      () => administer(workspaceOwner.token, workspaceId, episodeOf(member), 'deactivate'),
      deactivateEpisode(episodeOf(workspaceOwner)),
    );

    expectError(response, 'FORBIDDEN', 403);
    expect(await workspaceEpisode(episodeOf(member))).toMatchObject({ status: 'ACTIVE' });
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([]);
  });

  it('a target deactivated while the command waits answers 409 MEMBERSHIP_STATE_CONFLICT with no event', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

    const response = await whileWaiting(
      organization.id,
      () => administer(owner.token, workspaceId, episodeOf(member), 'deactivate'),
      deactivateEpisode(episodeOf(member)),
    );

    expectError(response, 'MEMBERSHIP_STATE_CONFLICT', 409);
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([]);
  });

  it.each(['workspace', 'organization'] as const)(
    'leave: a caller whose %s episode is deactivated while the leave waits answers 403, and the workspace episode does not end',
    async (level) => {
      const { organization, workspaceId } = await ownedWorkspace();
      const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

      const response = await whileWaiting(
        organization.id,
        () => leave(member.token, workspaceId),
        level === 'workspace'
          ? deactivateEpisode(episodeOf(member))
          : (holder) =>
              holder.query(
                `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
                  WHERE id = $1`,
                [member.episodeId],
              ),
      );

      expectError(response, 'FORBIDDEN', 403);
      expect(await workspaceEpisode(episodeOf(member))).toMatchObject({
        status: level === 'workspace' ? 'DEACTIVATED' : 'ACTIVE',
        endReason: null,
      });
      expect(await workspaceEventsOf(episodeOf(member))).toEqual([]);
    },
  );

  it('leave: a caller removed from the workspace while the leave waits answers 404, and the end reason stays REMOVED', async () => {
    const { organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

    const response = await whileWaiting(
      organization.id,
      () => leave(member.token, workspaceId),
      (holder) =>
        holder.query(
          `UPDATE workspace_memberships
              SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now(), updated_at = now()
            WHERE id = $1`,
          [episodeOf(member)],
        ),
    );

    expectError(response, 'NOT_FOUND', 404);
    expect(await workspaceEpisode(episodeOf(member))).toMatchObject({
      status: 'ENDED',
      endReason: 'REMOVED',
    });
    expect(await workspaceEventsOf(episodeOf(member))).toEqual([]);
  });
});

describe('the order of the checks', () => {
  it("the actor's own episode answers 403 before the state check and the last-owner rule", async () => {
    // The only effective owner: deactivate and remove would be LAST_OWNER, reactivate a conflict.
    const { organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const before = await organizationSnapshot(organization.id);

    for (const command of COMMANDS) {
      expectError(
        await administer(workspaceOwner.token, workspaceId, episodeOf(workspaceOwner), command),
        'FORBIDDEN',
        403,
      );
    }

    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it("the actor's authority answers before the target: a workspace member on an unknown episode gets 403", async () => {
    const { organization, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');

    for (const command of COMMANDS) {
      expectError(await administer(member.token, workspaceId, uuidv7(), command), 'FORBIDDEN', 403);
    }
  });
});

describe('the last-owner boundaries', () => {
  it('the only effective owner who is also an Organization Owner cannot leave', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    const ownEpisode = await joinWorkspace(
      workspaceId,
      organization.id,
      { userId: owner.userId, episodeId: organization.membership.id },
      'OWNER',
    );
    const before = await organizationSnapshot(organization.id);

    expectError(await leave(owner.token, workspaceId), 'LAST_OWNER', 409);

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await effectiveOwners(workspaceId)).toEqual([ownEpisode]);
  });

  it('an OWNER episode that is not effective is not protected: the only one is removed', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    const ineffective = await workspaceActorIn(
      workspaceId,
      organization.id,
      'deactivated in organization',
    );

    expect(
      expectWorkspaceMember(
        await administer(owner.token, workspaceId, episodeOf(ineffective), 'remove'),
      ),
    ).toMatchObject({ status: 'ENDED', role: 'OWNER', organizationStatus: 'DEACTIVATED' });
  });
});

describe('details of the record', () => {
  it('remove and leave advance updated_at', async () => {
    const { owner, organization, workspaceId } = await ownedWorkspace();
    const removed = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const leaving = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const past = new Date('2026-11-01T00:00:00.000Z');
    await fixtureClient().query(
      'UPDATE workspace_memberships SET updated_at = $2 WHERE id = ANY($1::uuid[])',
      [[episodeOf(removed), episodeOf(leaving)], past],
    );

    expectWorkspaceMember(await administer(owner.token, workspaceId, episodeOf(removed), 'remove'));
    expectDone(await leave(leaving.token, workspaceId), 204);

    for (const actor of [removed, leaving]) {
      const episode = await workspaceEpisode(episodeOf(actor));
      expect(episode.status).toBe('ENDED');
      expect(episode.updatedAt.getTime()).toBeGreaterThan(past.getTime());
    }
  });

  it('the log line of an unknown workspace names no organization', async () => {
    const { owner } = await ownedWorkspace();
    const workspaceId = uuidv7();
    const membershipId = uuidv7();
    const mark = logMark();

    for (const command of COMMANDS) {
      expectError(
        await administer(owner.token, workspaceId, membershipId, command),
        'NOT_FOUND',
        404,
      );
    }
    expectError(await leave(owner.token, workspaceId), 'NOT_FOUND', 404);

    for (const event of [
      ...COMMANDS.map((command) => `membership.${command}`),
      'membership.leave',
    ]) {
      const lines = logged(event, mark);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toHaveProperty('organizationId');
      expect(lines[0]).toMatchObject({
        level: WARN,
        outcome: 'NOT_FOUND',
        userId: owner.userId,
        workspaceId,
      });
    }
  });

  it('the list orders equal join times by ID, also across pages', async () => {
    const { owner, organization, workspaceId, workspaceOwner } = await ownedWorkspace();
    const users: string[] = [];
    for (let index = 0; index < 5; index += 1) users.push(await insertUser(fixtureClient()));
    // Episodes are written for the users from the last down, so user order is the reverse of
    // episode ID order: an index scan on (workspace_id, user_id) reads them reversed.
    const tied: string[] = [];
    for (const userId of [...users].reverse()) {
      tied.push(
        await insertWorkspaceMembership(fixtureClient(), {
          workspaceId,
          organizationId: organization.id,
          userId,
        }),
      );
    }
    tied.sort();
    // A bitmap heap scan reads the rows in the order their index entries point to. Setting
    // joined_at alone is a HOT update that keeps each row's first position, which is ID order,
    // so the status round trip below (a column of the partial indexes' predicates) moves every
    // row to a new position instead, from the highest ID down.
    for (const id of [...tied].reverse()) {
      await fixtureClient().query(
        `UPDATE workspace_memberships
            SET joined_at = (SELECT joined_at FROM workspace_memberships WHERE id = $2),
                status = 'DEACTIVATED'
          WHERE id = $1`,
        [id, tied.at(-1)],
      );
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'ACTIVE' WHERE id = $1`,
        [id],
      );
    }
    const scanned = async (order: string) =>
      (
        await fixtureClient().query<{ id: string }>(
          `SELECT id FROM workspace_memberships WHERE id = ANY($1::uuid[]) ORDER BY ${order}`,
          [tied],
        )
      ).rows.map((row) => row.id);
    // The premise of this test: neither the heap nor the user order hands the sort its rows in
    // ID order, so only the ID tie-break can produce it. The heap order is not named exactly: an
    // autovacuum during the updates frees positions that later versions of the rows take.
    expect(await scanned('ctid')).not.toEqual(tied);
    expect(await scanned('user_id')).toEqual([...tied].reverse());
    const path = membersPath(workspaceId);

    expect(expectPage(await as(owner.token).get(path)).items.map((item) => item.id)).toEqual([
      workspaceOwner.workspaceEpisodeId,
      ...tied,
    ]);
    const firstPage = expectPage(await as(owner.token).get(path).query({ limit: '3' }));
    expect(firstPage.nextCursor).toBe(tied[1]);
    const lastPage = expectPage(
      await as(owner.token)
        .get(path)
        .query({ limit: '3', cursor: firstPage.nextCursor ?? '' }),
    );
    expect(lastPage.items.map((item) => item.id)).toEqual(tied.slice(2));
  });
});

it('never logs an email address, a name, a token or a cookie', () => {
  expectNoSecretLogged();
});
