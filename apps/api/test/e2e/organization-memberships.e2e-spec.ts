// Organization membership administration through HTTP on real PostgreSQL: remove, deactivate,
// reactivate and leave (FR-05, FR-09), the wrong-actor answers of each, the answers for an
// episode already in the target state or ended, the last active owner of the organization
// (FR-05, AC-03) under two concurrent departures and two owners removing each other (V-01), the
// pending invitations of an owner who leaves ACTIVE, the rate limit and the log events. The
// cascade to workspace episodes is in organization-cascade.e2e-spec.ts.
import { organizationMemberSchema, paginatedEnvelopeSchema } from '@workaholyx/contracts';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertInvitation,
  insertOrganizationMembership,
  insertWorkspace,
} from '../support/fixtures';
import {
  accept,
  account,
  type Actor,
  ACTOR_STATES,
  actorIn,
  api,
  as,
  episodesOf,
  eventsOf,
  expectDone,
  expectError,
  expectFields,
  expectInvitation,
  expectLimited,
  expectMember,
  expectNoSecretLogged,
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
  verifiedAccount,
  WARN,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

type Command = 'remove' | 'deactivate' | 'reactivate';
const COMMANDS: readonly Command[] = ['remove', 'deactivate', 'reactivate'];

const administer = (
  sessionToken: string,
  organizationId: string,
  membershipId: string,
  command: Command,
) => as(sessionToken).post(`/organizations/${organizationId}/members/${membershipId}/${command}`);

const leave = (sessionToken: string, organizationId: string) =>
  as(sessionToken).post(`/organizations/${organizationId}/leave`);

/** The state of the subject each command accepts: deactivate and remove an ACTIVE one. */
const SUBJECT_STATE = {
  remove: 'member',
  deactivate: 'member',
  reactivate: 'deactivated',
} as const;

/** The status each command leaves its subject in. */
const RESULT_STATUS = { remove: 'ENDED', deactivate: 'DEACTIVATED', reactivate: 'ACTIVE' } as const;

const pageOfMembers = paginatedEnvelopeSchema(organizationMemberSchema);

/** The IDs of the organization's ACTIVE OWNER episodes. */
async function activeOwners(organizationId: string): Promise<string[]> {
  const rows = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM organization_memberships
     WHERE organization_id = ${organizationId}::uuid AND status = 'ACTIVE' AND role = 'OWNER'
     ORDER BY id`;
  return rows.map((row) => row.id);
}

const episodeOf = (actor: Actor): string => {
  if (actor.episodeId === null) throw new Error('The actor has no episode.');
  return actor.episodeId;
};

/** Every field of a membership log line: IDs and an outcome, nothing a user typed. */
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
].sort();

describe('who may remove, deactivate and reactivate, and the answer for every other caller', () => {
  const cells = COMMANDS.flatMap((command) => ACTOR_STATES.map((state) => [command, state]));

  it.each(cells as [Command, (typeof ACTOR_STATES)[number]][])(
    '%s by an actor in state %s',
    async (command, state) => {
      const { organization } = await ownedOrganization();
      const subject = await actorIn(organization.id, SUBJECT_STATE[command]);
      const actor = await actorIn(organization.id, state);
      const before = await organizationSnapshot(organization.id);

      const response = await administer(actor.token, organization.id, episodeOf(subject), command);

      if (state === 'owner') {
        expect(expectMember(response)).toMatchObject({
          id: subject.episodeId,
          status: RESULT_STATUS[command],
        });
        return;
      }
      if (state === 'none' || state === 'ended') expectError(response, 'NOT_FOUND', 404);
      else expectError(response, 'FORBIDDEN', 403);
      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );

  it.each(COMMANDS)(
    "%s on the actor's own episode answers 403 and changes nothing",
    async (command) => {
      const { owner, organization } = await ownedOrganization();
      await actorIn(organization.id, 'owner');
      const before = await organizationSnapshot(organization.id);

      expectError(
        await administer(owner.token, organization.id, organization.membership.id, command),
        'FORBIDDEN',
        403,
      );

      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );

  it.each(ACTOR_STATES)('leave by an actor in state %s', async (state) => {
    const { organization } = await ownedOrganization();
    const actor = await actorIn(organization.id, state);
    const before = await organizationSnapshot(organization.id);

    const response = await leave(actor.token, organization.id);

    if (state === 'member' || state === 'owner') {
      expectDone(response, 204);
      expect(await episodesOf(organization.id, actor.userId)).toEqual([
        expect.objectContaining({ id: actor.episodeId, status: 'ENDED', endReason: 'LEFT' }),
      ]);
      return;
    }
    if (state === 'deactivated') expectError(response, 'FORBIDDEN', 403);
    else expectError(response, 'NOT_FOUND', 404);
    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it.each(COMMANDS)(
    '%s of a membership of another organization answers 404 and changes neither organization',
    async (command) => {
      const { owner, organization } = await ownedOrganization();
      const other = await ownedOrganization();
      const stranger = await actorIn(other.organization.id, SUBJECT_STATE[command]);
      const before = [
        await organizationSnapshot(organization.id),
        await organizationSnapshot(other.organization.id),
      ];

      expectError(
        await administer(owner.token, organization.id, episodeOf(stranger), command),
        'NOT_FOUND',
        404,
      );
      expectError(
        await administer(owner.token, organization.id, uuidv7(), command),
        'NOT_FOUND',
        404,
      );

      expect([
        await organizationSnapshot(organization.id),
        await organizationSnapshot(other.organization.id),
      ]).toEqual(before);
    },
  );
});

describe('the order of the checks', () => {
  // The actor's authority is read before the subject, so a member without it learns nothing
  // about a membership ID: missing, foreign, ended or already in the target state all answer 403.
  const cells = COMMANDS.flatMap((command) =>
    (['member', 'deactivated'] as const).map((state) => [command, state] as const),
  );

  it.each(cells)(
    '%s by an actor in state %s answers 403 whatever the subject is',
    async (command, state) => {
      const { organization } = await ownedOrganization();
      const other = await ownedOrganization();
      const actor = await actorIn(organization.id, state);
      const subjects = [
        uuidv7(),
        episodeOf(await actorIn(other.organization.id, SUBJECT_STATE[command])),
        episodeOf(await actorIn(organization.id, 'ended')),
        episodeOf(
          await actorIn(organization.id, command === 'reactivate' ? 'member' : 'deactivated'),
        ),
      ];
      const before = await organizationSnapshot(organization.id);

      for (const subject of subjects) {
        expectError(
          await administer(actor.token, organization.id, subject, command),
          'FORBIDDEN',
          403,
        );
      }

      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );

  it('the only active owner deactivating their own episode answers 403, not 409, and changes nothing', async () => {
    const { owner, organization } = await ownedOrganization();
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();

    expectError(
      await administer(owner.token, organization.id, organization.membership.id, 'deactivate'),
      'FORBIDDEN',
      403,
    );

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(logged('membership.deactivate', mark)).toEqual([
      expect.objectContaining({ level: WARN, outcome: 'FORBIDDEN' }),
    ]);
  });
});

describe('a request body', () => {
  // The routes read no body: a body naming another episode, organization, status or role
  // changes nothing about what the command does.
  it.each([...COMMANDS, 'leave'] as const)('is ignored by %s', async (command) => {
    const { owner, organization } = await ownedOrganization();
    const other = await ownedOrganization();
    // A MEMBER for every command, so a role taken from the body would show.
    const subject = await actorIn(organization.id, 'member');
    if (command === 'reactivate') {
      await fixtureClient().query(
        `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
          WHERE id = $1`,
        [subject.episodeId],
      );
    }
    const bystander = await actorIn(organization.id, 'member');
    const body = {
      status: 'ENDED',
      role: 'OWNER',
      membershipId: bystander.episodeId,
      organizationId: other.organization.id,
    };
    const elsewhere = await organizationSnapshot(other.organization.id);

    if (command === 'leave') {
      expectDone(
        await as(subject.token).post(`/organizations/${organization.id}/leave`).send(body),
        204,
      );
    } else {
      expect(
        expectMember(
          await as(owner.token)
            .post(`/organizations/${organization.id}/members/${episodeOf(subject)}/${command}`)
            .send(body),
        ),
      ).toMatchObject({ id: subject.episodeId, role: 'MEMBER', status: RESULT_STATUS[command] });
    }

    expect(await episodesOf(organization.id, subject.userId)).toEqual([
      expect.objectContaining({
        role: 'MEMBER',
        status: command === 'leave' ? 'ENDED' : RESULT_STATUS[command],
      }),
    ]);
    expect(await episodesOf(organization.id, bystander.userId)).toEqual([
      expect.objectContaining({ status: 'ACTIVE', role: 'MEMBER' }),
    ]);
    expect(await organizationSnapshot(other.organization.id)).toEqual(elsewhere);
  });
});

describe('POST /organizations/:organizationId/members/:membershipId/remove', () => {
  it('ends an active member as REMOVED with one event by the owner, and the member loses access', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const mark = logMark();

    const removed = expectMember(
      await administer(owner.token, organization.id, episodeOf(member), 'remove'),
    );

    const [episode] = await episodesOf(organization.id, member.userId);
    expect(episode).toMatchObject({ status: 'ENDED', endReason: 'REMOVED', deactivatedAt: null });
    expect(episode?.endedAt).toBeInstanceOf(Date);
    expect(removed).toEqual({
      id: member.episodeId,
      userId: member.userId,
      name: expect.any(String) as string,
      email: member.email,
      role: 'MEMBER',
      status: 'ENDED',
      joinedAt: episode?.joinedAt.toISOString(),
      deactivatedAt: null,
      endedAt: episode?.endedAt?.toISOString(),
    });
    expect(await eventsOf(episodeOf(member))).toEqual([
      { eventType: 'REMOVED', actorUserId: owner.userId, invitationId: null },
    ]);
    expectError(await as(member.token).get(`/organizations/${organization.id}`), 'NOT_FOUND', 404);
    const list = pageOfMembers.parse(
      (await as(owner.token).get(`/organizations/${organization.id}/members`)).body,
    );
    expect(list.data.map((item) => item.id)).toEqual([organization.membership.id]);

    const lines = logged('membership.remove', mark);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
    expect(lines[0]).toMatchObject({
      level: INFO,
      outcome: 'OK',
      userId: owner.userId,
      organizationId: organization.id,
      membershipId: member.episodeId,
    });
  });

  it('removes a DEACTIVATED owner while the actor is the only active owner, keeping its deactivatedAt', async () => {
    const { owner, organization } = await ownedOrganization();
    const deactivated = await actorIn(organization.id, 'deactivated');
    const [before] = await episodesOf(organization.id, deactivated.userId);

    expect(
      expectMember(
        await administer(owner.token, organization.id, episodeOf(deactivated), 'remove'),
      ),
    ).toMatchObject({ status: 'ENDED', role: 'OWNER' });

    expect(await episodesOf(organization.id, deactivated.userId)).toEqual([
      expect.objectContaining({
        status: 'ENDED',
        endReason: 'REMOVED',
        deactivatedAt: before?.deactivatedAt,
      }),
    ]);
  });

  it.each(COMMANDS)('%s of an ENDED episode answers 404 and changes nothing', async (command) => {
    const { owner, organization } = await ownedOrganization();
    const ended = await actorIn(organization.id, 'ended');
    const before = await organizationSnapshot(organization.id);

    expectError(
      await administer(owner.token, organization.id, episodeOf(ended), command),
      'NOT_FOUND',
      404,
    );

    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });
});

describe('deactivate and reactivate', () => {
  it('deactivate suspends an active member with one event; reactivate restores it with another, no invitation needed', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');

    const deactivated = expectMember(
      await administer(owner.token, organization.id, episodeOf(member), 'deactivate'),
    );
    expect(deactivated).toMatchObject({ status: 'DEACTIVATED', endedAt: null });
    expect(deactivated.deactivatedAt).not.toBeNull();
    expectError(await as(member.token).get(`/organizations/${organization.id}`), 'FORBIDDEN', 403);

    const reactivated = expectMember(
      await administer(owner.token, organization.id, episodeOf(member), 'reactivate'),
    );
    expect(reactivated).toMatchObject({ status: 'ACTIVE', deactivatedAt: null, endedAt: null });
    expect(await episodesOf(organization.id, member.userId)).toEqual([
      expect.objectContaining({ id: member.episodeId, status: 'ACTIVE', deactivatedAt: null }),
    ]);
    expect(await eventsOf(episodeOf(member))).toEqual([
      { eventType: 'DEACTIVATED', actorUserId: owner.userId, invitationId: null },
      { eventType: 'REACTIVATED', actorUserId: owner.userId, invitationId: null },
    ]);
    expect((await as(member.token).get(`/organizations/${organization.id}`)).status).toBe(200);
  });

  it.each([
    ['deactivate', 'deactivated'],
    ['reactivate', 'member'],
  ] as const)(
    '%s of an episode already in that state answers 409 MEMBERSHIP_STATE_CONFLICT and changes nothing',
    async (command, state) => {
      const { owner, organization } = await ownedOrganization();
      const subject = await actorIn(organization.id, state);
      const before = await organizationSnapshot(organization.id);
      const mark = logMark();

      expectError(
        await administer(owner.token, organization.id, episodeOf(subject), command),
        'MEMBERSHIP_STATE_CONFLICT',
        409,
      );

      expect(await organizationSnapshot(organization.id)).toEqual(before);
      expect(logged(`membership.${command}`, mark)).toEqual([
        expect.objectContaining({
          level: WARN,
          outcome: 'MEMBERSHIP_STATE_CONFLICT',
          membershipId: subject.episodeId,
        }),
      ]);
    },
  );
});

describe('POST /organizations/:organizationId/leave', () => {
  it("ends the caller's episode as LEFT with the caller as actor; a second leave answers 404", async () => {
    const { organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const mark = logMark();

    expectDone(await leave(member.token, organization.id), 204);

    expect(await episodesOf(organization.id, member.userId)).toEqual([
      expect.objectContaining({
        status: 'ENDED',
        endReason: 'LEFT',
        endedAt: expect.any(Date) as Date,
      }),
    ]);
    expect(await eventsOf(episodeOf(member))).toEqual([
      { eventType: 'LEFT', actorUserId: member.userId, invitationId: null },
    ]);
    expect(logged('membership.leave', mark)).toEqual([
      expect.objectContaining({
        level: INFO,
        outcome: 'OK',
        userId: member.userId,
        organizationId: organization.id,
        membershipId: member.episodeId,
      }),
    ]);

    expectError(await leave(member.token, organization.id), 'NOT_FOUND', 404);
  });
});

describe('the last active owner of the organization', () => {
  it.each([
    ['alone', () => Promise.resolve()],
    [
      'with a pending OWNER invitation',
      async (organizationId: string, ownerToken: string) => {
        expectInvitation(
          await as(ownerToken)
            .post(`/organizations/${organizationId}/invitations`)
            .send({ email: (await verifiedAccount()).email, role: 'OWNER' }),
          201,
        );
      },
    ],
    [
      'with a DEACTIVATED second owner',
      async (organizationId: string) => {
        await actorIn(organizationId, 'deactivated');
      },
    ],
    [
      'with an active MEMBER',
      async (organizationId: string) => {
        await actorIn(organizationId, 'member');
      },
    ],
  ] as const)('cannot leave %s: 409 LAST_OWNER and no row changes', async (_, arrange) => {
    const { owner, organization } = await ownedOrganization();
    await arrange(organization.id, owner.token);
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();

    expectError(await leave(owner.token, organization.id), 'LAST_OWNER', 409);

    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(logged('membership.leave', mark)).toEqual([
      expect.objectContaining({
        level: WARN,
        outcome: 'LAST_OWNER',
        membershipId: organization.membership.id,
      }),
    ]);
  });

  it('with a second active owner, the first leaves, and the second can deactivate, reactivate and remove another owner', async () => {
    const { owner, organization } = await ownedOrganization();
    const second = await actorIn(organization.id, 'owner');
    const third = await actorIn(organization.id, 'owner');

    expectMember(await administer(second.token, organization.id, episodeOf(third), 'deactivate'));
    expectMember(await administer(second.token, organization.id, episodeOf(third), 'reactivate'));
    expectMember(await administer(second.token, organization.id, episodeOf(third), 'remove'));
    expectDone(await leave(owner.token, organization.id), 204);

    expect(await activeOwners(organization.id)).toEqual([second.episodeId]);
  });
});

describe('the last owner under concurrency', () => {
  it('two owners leave at once: the second waits on the organization row, then one 204, one 409, one active owner', async () => {
    const { owner, organization } = await ownedOrganization();
    const second = await actorIn(organization.id, 'owner');
    const barrier = useBarrier();
    const leaving = barrier.checkpoint('first departure holds its locks', 'beforeCommit', {
      label: 'membership.leave',
      attempt: 1,
    });

    const first = leave(owner.token, organization.id).then((response) => response);
    await leaving.reached;
    const other = leave(second.token, organization.id).then((response) => response);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
    expect(await waitsOnOrganizationRow(waiter)).toBe(true);
    leaving.release();

    expectDone(await first, 204);
    expectError(await other, 'LAST_OWNER', 409);
    expect(await activeOwners(organization.id)).toEqual([second.episodeId]);
  });

  it('each of two owners removes the other: one 200, one 404 (its actor has no current episode), one active owner', async () => {
    const { owner, organization } = await ownedOrganization();
    const second = await actorIn(organization.id, 'owner');
    const barrier = useBarrier();
    const removing = barrier.checkpoint('first removal holds its locks', 'beforeCommit', {
      label: 'membership.remove',
      attempt: 1,
    });

    const first = administer(owner.token, organization.id, episodeOf(second), 'remove').then(
      (response) => response,
    );
    await removing.reached;
    const other = administer(
      second.token,
      organization.id,
      organization.membership.id,
      'remove',
    ).then((response) => response);
    const waiter = await lockWaiterPid();
    await waitUntilBlocked(testDb().prisma, waiter);
    expect(await waitsOnOrganizationRow(waiter)).toBe(true);
    removing.release();

    expectMember(await first);
    expectError(await other, 'NOT_FOUND', 404);
    expect(await activeOwners(organization.id)).toEqual([organization.membership.id]);
  });
});

describe("leave reads the caller's episode under the organization lock", () => {
  it.each([
    ['deactivated', 'FORBIDDEN', 403],
    ['removed', 'NOT_FOUND', 404],
  ] as const)(
    'a caller %s while the leave waits on the organization row gets the answer of the committed state, and the episode stays as that change left it',
    async (change, code, status) => {
      const { organization } = await ownedOrganization();
      const member = await actorIn(organization.id, 'member');
      const holder = await openClient();
      try {
        await holder.query('BEGIN');
        const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [
          organization.id,
        ]);
        const pending = leave(member.token, organization.id).then((response) => response);
        const waiter = await lockWaiterPid();
        const wait = await waitUntilBlocked(testDb().prisma, waiter);
        expect(wait.blockingPids).toEqual([rows[0]?.pid]);
        expect(await waitsOnOrganizationRow(waiter)).toBe(true);
        await holder.query(
          change === 'deactivated'
            ? `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
                WHERE id = $1`
            : `UPDATE organization_memberships
                  SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now()
                WHERE id = $1`,
          [episodeOf(member)],
        );
        await holder.query('COMMIT');
        expectError(await pending, code, status);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
      expect(await episodesOf(organization.id, member.userId)).toEqual([
        expect.objectContaining({
          id: episodeOf(member),
          status: change === 'deactivated' ? 'DEACTIVATED' : 'ENDED',
          endReason: change === 'deactivated' ? null : 'REMOVED',
        }),
      ]);
      expect(await eventsOf(episodeOf(member))).toEqual([]);
    },
  );
});

/** Whether `pid` holds the tuple lock of a row of `organizations`: it queues on that row. */
async function waitsOnOrganizationRow(pid: number): Promise<boolean> {
  const [row] = await testDb().prisma.$queryRaw<{ waits: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_locks
       WHERE pid = ${pid} AND locktype = 'tuple' AND relation = 'organizations'::regclass
    ) AS waits`;
  return row?.waits === true;
}

describe('the pending invitations of an owner who leaves ACTIVE', () => {
  /**
   * Two owners. The second issued, in this organization, a pending organization invitation, a
   * pending workspace invitation, a pending one already past its expiry and a cancelled one; the
   * first issued one pending invitation. The second is also an active owner of another
   * organization, with a pending invitation there.
   */
  async function invitingOwners() {
    const { owner, organization } = await ownedOrganization();
    const second = await actorIn(organization.id, 'owner');
    const issue = async (token: string) =>
      expectInvitation(
        await as(token)
          .post(`/organizations/${organization.id}/invitations`)
          .send({ email: fakeEmail(), role: 'MEMBER' }),
        201,
      ).id;
    const theirs = await issue(second.token);
    const workspaceId = await insertWorkspace(fixtureClient(), {
      organizationId: organization.id,
      status: 'ACTIVE',
      activatedAt: new Date(),
    });
    const theirWorkspaceInvitation = await insertInvitation(fixtureClient(), {
      workspaceId,
      inviterUserId: second.userId,
      role: 'OWNER',
    });
    const theirCancelled = await insertInvitation(fixtureClient(), {
      organizationId: organization.id,
      inviterUserId: second.userId,
      status: 'CANCELLED',
      closedAt: new Date(),
    });
    const theirExpired = await insertInvitation(fixtureClient(), {
      organizationId: organization.id,
      inviterUserId: second.userId,
      expiresAt: new Date(Date.now() - 60_000),
    });
    const others = await issue(owner.token);
    const elsewhere = (await ownedOrganization()).organization.id;
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: elsewhere,
      userId: second.userId,
      role: 'OWNER',
    });
    const theirsElsewhere = await insertInvitation(fixtureClient(), {
      organizationId: elsewhere,
      inviterUserId: second.userId,
    });
    return {
      owner,
      organization,
      second,
      theirs,
      theirWorkspaceInvitation,
      theirCancelled,
      theirExpired,
      others,
      elsewhere,
      theirsElsewhere,
    };
  }

  async function statuses(organizationId: string): Promise<Record<string, [string, boolean]>> {
    return Object.fromEntries(
      (await invitationsOf(organizationId)).map((row) => [row.id, [row.status, row.closed]]),
    );
  }

  it.each(['remove', 'deactivate', 'leave'] as const)(
    '%s marks every pending invitation of theirs in the organization INVALIDATED, expired ones included, and leaves the others alone, in another organization too',
    async (command) => {
      const scene = await invitingOwners();
      const token = await tokenOfInvitation(scene.theirs);
      const elsewhere = await organizationSnapshot(scene.elsewhere);

      if (command === 'leave')
        expectDone(await leave(scene.second.token, scene.organization.id), 204);
      else {
        expectMember(
          await administer(
            scene.owner.token,
            scene.organization.id,
            episodeOf(scene.second),
            command,
          ),
        );
      }

      expect(await statuses(scene.organization.id)).toMatchObject({
        [scene.theirs]: ['INVALIDATED', true],
        [scene.theirWorkspaceInvitation]: ['INVALIDATED', true],
        [scene.theirCancelled]: ['CANCELLED', true],
        [scene.theirExpired]: ['INVALIDATED', true],
        [scene.others]: ['PENDING', false],
      });
      expect(await statuses(scene.elsewhere)).toEqual({
        [scene.theirsElsewhere]: ['PENDING', false],
      });
      expect(await organizationSnapshot(scene.elsewhere)).toEqual(elsewhere);
      const invitee = await verifiedAccount();
      expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);
    },
  );

  it('a reactivation restores none of them', async () => {
    const scene = await invitingOwners();
    const id = episodeOf(scene.second);
    expectMember(await administer(scene.owner.token, scene.organization.id, id, 'deactivate'));

    expectMember(await administer(scene.owner.token, scene.organization.id, id, 'reactivate'));

    expect(await statuses(scene.organization.id)).toMatchObject({
      [scene.theirs]: ['INVALIDATED', true],
      [scene.theirWorkspaceInvitation]: ['INVALIDATED', true],
      [scene.others]: ['PENDING', false],
    });
  });
});

describe('validation, session and verification', () => {
  const routes = [
    ['remove', (token: string, org: string, id: string) => administer(token, org, id, 'remove')],
    [
      'deactivate',
      (token: string, org: string, id: string) => administer(token, org, id, 'deactivate'),
    ],
    [
      'reactivate',
      (token: string, org: string, id: string) => administer(token, org, id, 'reactivate'),
    ],
  ] as const;

  it.each(routes)('%s: malformed IDs answer 400 with their field paths', async (_, route) => {
    const { owner, organization } = await ownedOrganization();
    expectFields(await route(owner.token, organization.id, 'not-an-id'), ['params.membershipId']);
    expectFields(await route(owner.token, 'not-an-id', organization.membership.id), [
      'params.organizationId',
    ]);
  });

  it('leave: a malformed organization ID answers 400 with its field path', async () => {
    const { owner } = await ownedOrganization();
    expectFields(await leave(owner.token, 'not-an-id'), ['params.organizationId']);
  });

  it('every route answers 401 without a session and 403 EMAIL_NOT_VERIFIED while unverified', async () => {
    const { organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const unverified = await account();
    const paths = [
      ...COMMANDS.map(
        (command) => `/organizations/${organization.id}/members/${episodeOf(member)}/${command}`,
      ),
      `/organizations/${organization.id}/leave`,
    ];
    const before = await organizationSnapshot(organization.id);

    for (const path of paths) {
      expectError(await api().post(path), 'UNAUTHENTICATED', 401);
      expectError(await as(unverified.token).post(path), 'EMAIL_NOT_VERIFIED', 403);
    }

    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });
});

describe('the governance.write limit', () => {
  it.each([...COMMANDS, 'leave'] as const)(
    '%s counts together with the organization update: 429 after 120 writes, nothing changed',
    async (command) => {
      const { owner, organization } = await ownedOrganization();
      const subject = await actorIn(
        organization.id,
        command === 'leave' ? 'member' : SUBJECT_STATE[command],
      );
      const actor = command === 'leave' ? subject : owner;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        expect(
          (
            await as(actor.token)
              .patch(`/organizations/${organization.id}`)
              .send({ name: uniqueName() })
          ).status,
        ).toBe(command === 'leave' ? 403 : 200);
      }
      const before = await organizationSnapshot(organization.id);

      const response =
        command === 'leave'
          ? await leave(actor.token, organization.id)
          : await administer(actor.token, organization.id, episodeOf(subject), command);

      expectLimited(response, 3600);
      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );
});

it('never logs an email address, an organization name, a token or a cookie', () => {
  expectNoSecretLogged();
});
