// What a change of an organization episode does to the same user's workspace episodes, through
// HTTP on real PostgreSQL: removal and departure end every current one in that organization and
// nothing elsewhere (AC-25, AC-41); suspension and reactivation leave them as they are (AC-26);
// the last effective owner of an ACTIVE workspace blocks the whole command, a PENDING_ACTIVATION
// workspace does not (FR-06, FR-08, AC-03); and the locks are the organization row, then exactly
// the affected workspaces in ID order (System Design §4.8.3). Workspaces and their episodes are
// fixtures: no route creates them before B4.
import type { LockEvent } from '../../src/common/database/transaction';
import {
  insertOrganization,
  insertOrganizationMembership,
  insertWorkspace,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  accountState,
  type Actor,
  actorIn,
  as,
  episodesOf,
  eventsOf,
  expectDone,
  expectError,
  expectMember,
  expectNoSecretLogged,
  fixtureClient,
  organizationSnapshot,
  ownedOrganization,
  setupGovernanceApp,
  useTransactionHooks,
  workspaceEpisodesOf,
  workspaceEventsOf,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

type Command = 'remove' | 'deactivate' | 'reactivate' | 'leave';

const PAST = new Date('2026-11-01T00:00:00.000Z');

const episodeOf = (actor: Actor): string => {
  if (actor.episodeId === null) throw new Error('The actor has no episode.');
  return actor.episodeId;
};

function run(command: Command, ownerToken: string, organizationId: string, subject: Actor) {
  if (command === 'leave') return as(subject.token).post(`/organizations/${organizationId}/leave`);
  return as(ownerToken).post(
    `/organizations/${organizationId}/members/${episodeOf(subject)}/${command}`,
  );
}

/** An ACTIVE workspace, or a PENDING_ACTIVATION one, in the organization. */
const workspaceIn = (organizationId: string, status: 'ACTIVE' | 'PENDING_ACTIVATION' = 'ACTIVE') =>
  insertWorkspace(fixtureClient(), {
    organizationId,
    status,
    activatedAt: status === 'ACTIVE' ? new Date() : null,
  });

interface EpisodeOptions {
  readonly role?: 'OWNER' | 'MEMBER';
  readonly status?: 'ACTIVE' | 'DEACTIVATED' | 'ENDED';
  readonly reviewerEligible?: boolean;
}

/** A workspace episode of `actor`, bound to its current organization episode. */
const workspaceEpisode = (actor: Actor, workspaceId: string, options: EpisodeOptions = {}) =>
  insertWorkspaceMembership(fixtureClient(), {
    workspaceId,
    userId: actor.userId,
    organizationMembershipId: episodeOf(actor),
    role: options.role ?? 'MEMBER',
    reviewerEligible: options.reviewerEligible ?? false,
    status: options.status ?? 'ACTIVE',
    endReason: options.status === 'ENDED' ? 'REMOVED' : null,
    endedAt: options.status === 'ENDED' ? PAST : null,
    deactivatedAt: options.status === 'DEACTIVATED' ? PAST : null,
  });

/**
 * An organization with its owner and a subject who is an organization MEMBER and has episodes in
 * four workspaces: OWNER of `owned` next to another effective owner, MEMBER of `joined`,
 * DEACTIVATED in `suspended` on its own, and ENDED in `left`. `untouched` holds no episode of
 * the subject. The subject also belongs to a second organization, with a workspace episode there.
 */
async function scene() {
  const { owner, organization } = await ownedOrganization();
  const subject = await actorIn(organization.id, 'member');
  const coOwner = await actorIn(organization.id, 'member');
  const owned = await workspaceIn(organization.id);
  const joined = await workspaceIn(organization.id);
  const suspended = await workspaceIn(organization.id);
  const left = await workspaceIn(organization.id);
  const untouched = await workspaceIn(organization.id);
  const episodes = {
    owned: await workspaceEpisode(subject, owned, { role: 'OWNER', reviewerEligible: true }),
    joined: await workspaceEpisode(subject, joined),
    suspended: await workspaceEpisode(subject, suspended, { status: 'DEACTIVATED' }),
    left: await workspaceEpisode(subject, left, { status: 'ENDED' }),
  };
  await workspaceEpisode(coOwner, owned, { role: 'OWNER' });
  await workspaceEpisode(coOwner, untouched, { role: 'OWNER' });

  const elsewhere = await ownedOrganization();
  const elsewhereEpisode = await insertOrganizationMembership(fixtureClient(), {
    organizationId: elsewhere.organization.id,
    userId: subject.userId,
    role: 'MEMBER',
  });
  await insertWorkspaceMembership(fixtureClient(), {
    workspaceId: await workspaceIn(elsewhere.organization.id),
    userId: subject.userId,
    organizationMembershipId: elsewhereEpisode,
  });
  return {
    owner,
    organization,
    subject,
    coOwner,
    workspaces: { owned, joined, suspended, left, untouched },
    episodes,
    elsewhere: elsewhere.organization.id,
  };
}

describe('removal and departure end the workspace episodes of the organization', () => {
  it.each([
    ['remove', 'REMOVED'],
    ['leave', 'LEFT'],
  ] as const)(
    '%s: every current workspace episode becomes ENDED with ORGANIZATION_ENDED and one ENDED_BY_ORGANIZATION event; nothing else changes',
    async (command, reason) => {
      const s = await scene();
      const before = {
        all: await workspaceEpisodesOf(s.subject.userId),
        coOwner: await workspaceEpisodesOf(s.coOwner.userId),
        elsewhere: await organizationSnapshot(s.elsewhere),
        account: await accountState(s.subject.userId),
      };
      const actor = command === 'leave' ? s.subject.userId : s.owner.userId;

      const response = await run(command, s.owner.token, s.organization.id, s.subject);
      if (command === 'leave') expectDone(response, 204);
      else expect(expectMember(response)).toMatchObject({ status: 'ENDED' });

      expect(await episodesOf(s.organization.id, s.subject.userId)).toEqual([
        expect.objectContaining({ status: 'ENDED', endReason: reason }),
      ]);
      expect(await eventsOf(episodeOf(s.subject))).toEqual([
        { eventType: reason, actorUserId: actor, invitationId: null },
      ]);
      const after = await workspaceEpisodesOf(s.subject.userId);
      for (const name of ['owned', 'joined', 'suspended'] as const) {
        const id = s.episodes[name];
        const old = before.all.find((row) => row.id === id);
        expect(after.find((row) => row.id === id)).toEqual({
          ...old,
          status: 'ENDED',
          endReason: 'ORGANIZATION_ENDED',
          endedAt: expect.any(Date) as Date,
        });
        expect(await workspaceEventsOf(id)).toEqual([
          { eventType: 'ENDED_BY_ORGANIZATION', actorUserId: actor, invitationId: null },
        ]);
      }
      const leftBefore = before.all.find((row) => row.id === s.episodes.left);
      expect(after.find((row) => row.id === s.episodes.left)).toEqual(leftBefore);
      expect(await workspaceEventsOf(s.episodes.left)).toEqual([]);
      expect(after.filter((row) => row.organizationId === s.elsewhere)).toEqual(
        before.all.filter((row) => row.organizationId === s.elsewhere),
      );
      expect(await organizationSnapshot(s.elsewhere)).toEqual(before.elsewhere);
      expect(await workspaceEpisodesOf(s.coOwner.userId)).toEqual(before.coOwner);
      expect(await accountState(s.subject.userId)).toEqual(before.account);
    },
  );
});

describe('suspension keeps the workspace episodes as they are', () => {
  it('deactivate then reactivate: every workspace episode is identical throughout, the independently suspended and ended ones included', async () => {
    const s = await scene();
    const before = await workspaceEpisodesOf(s.subject.userId);

    expect(
      expectMember(await run('deactivate', s.owner.token, s.organization.id, s.subject)),
    ).toMatchObject({ status: 'DEACTIVATED' });
    expect(await workspaceEpisodesOf(s.subject.userId)).toEqual(before);

    expect(
      expectMember(await run('reactivate', s.owner.token, s.organization.id, s.subject)),
    ).toMatchObject({ status: 'ACTIVE' });
    expect(await workspaceEpisodesOf(s.subject.userId)).toEqual(before);
    for (const id of Object.values(s.episodes)) expect(await workspaceEventsOf(id)).toEqual([]);
  });
});

describe('the last effective owner of an affected workspace', () => {
  /** The subject is the only OWNER of `owned`, and an ordinary member of two others. */
  async function onlyOwner(status: 'ACTIVE' | 'PENDING_ACTIVATION' = 'ACTIVE') {
    const { owner, organization } = await ownedOrganization();
    const subject = await actorIn(organization.id, 'member');
    const owned = await workspaceIn(organization.id, status);
    await workspaceEpisode(subject, owned, { role: 'OWNER' });
    await workspaceEpisode(subject, await workspaceIn(organization.id));
    await workspaceEpisode(subject, await workspaceIn(organization.id));
    return { owner, organization, subject, owned };
  }

  it.each(['remove', 'leave', 'deactivate'] as const)(
    '%s answers 409 LAST_OWNER and leaves every row of the organization as it was',
    async (command) => {
      const { owner, organization, subject } = await onlyOwner();
      const before = await organizationSnapshot(organization.id);

      expectError(await run(command, owner.token, organization.id, subject), 'LAST_OWNER', 409);

      expect(await organizationSnapshot(organization.id)).toEqual(before);
    },
  );

  it('a PENDING_ACTIVATION workspace is exempt: the same subject is removed, with every workspace episode ended', async () => {
    const { owner, organization, subject } = await onlyOwner('PENDING_ACTIVATION');

    expectMember(await run('remove', owner.token, organization.id, subject));

    const episodes = await workspaceEpisodesOf(subject.userId);
    expect(episodes).toHaveLength(3);
    expect(episodes.every((row) => row.endReason === 'ORGANIZATION_ENDED')).toBe(true);
  });

  it.each([
    ['whose workspace episode is DEACTIVATED', 'workspace'],
    ['whose organization episode is DEACTIVATED', 'organization'],
  ] as const)('another workspace OWNER %s does not count: 409 LAST_OWNER', async (_, level) => {
    const { owner, organization, subject, owned } = await onlyOwner();
    const other = await actorIn(organization.id, 'member');
    await workspaceEpisode(other, owned, {
      role: 'OWNER',
      status: level === 'workspace' ? 'DEACTIVATED' : 'ACTIVE',
    });
    if (level === 'organization') {
      await fixtureClient().query(
        `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
            WHERE id = $1`,
        [other.episodeId],
      );
    }
    const before = await organizationSnapshot(organization.id);

    expectError(await run('remove', owner.token, organization.id, subject), 'LAST_OWNER', 409);

    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  // Only another effective OWNER of the same workspace lifts the rule: not an ordinary member of
  // it, not an ended owner of it, and not an effective owner of another workspace of the
  // organization in which the subject is a co-owner.
  const others = [
    ['an active MEMBER of the workspace', 'member'],
    ['an OWNER of the workspace whose episode is ENDED', 'ended'],
    ['an effective OWNER of another workspace the subject co-owns', 'elsewhere'],
  ] as const;
  const otherCells = (['remove', 'leave', 'deactivate'] as const).flatMap((command) =>
    others.map(([label, kind]) => [command, label, kind] as const),
  );

  it.each(otherCells)('%s with %s: 409 LAST_OWNER, nothing changed', async (command, _, kind) => {
    const { owner, organization, subject, owned } = await onlyOwner();
    const other = await actorIn(organization.id, 'member');
    if (kind === 'elsewhere') {
      const coOwned = await workspaceIn(organization.id);
      await workspaceEpisode(subject, coOwned, { role: 'OWNER' });
      await workspaceEpisode(other, coOwned, { role: 'OWNER' });
    } else {
      await workspaceEpisode(other, owned, {
        role: kind === 'member' ? 'MEMBER' : 'OWNER',
        status: kind === 'ended' ? 'ENDED' : 'ACTIVE',
      });
    }
    const before = await organizationSnapshot(organization.id);

    expectError(await run(command, owner.token, organization.id, subject), 'LAST_OWNER', 409);

    expect(await organizationSnapshot(organization.id)).toEqual(before);
  });

  it('an active Organization Owner without an OWNER episode in the workspace does not count for it', async () => {
    const { organization, subject } = await onlyOwner();
    const secondOwner = await actorIn(organization.id, 'owner');

    expectError(await run('leave', secondOwner.token, organization.id, subject), 'LAST_OWNER', 409);
  });

  it('a subject who is not an effective owner blocks nothing: DEACTIVATED in the workspace, or in the organization', async () => {
    const { owner, organization } = await ownedOrganization();
    const inWorkspace = await actorIn(organization.id, 'member');
    await workspaceEpisode(inWorkspace, await workspaceIn(organization.id), {
      role: 'OWNER',
      status: 'DEACTIVATED',
    });
    const inOrganization = await actorIn(organization.id, 'member');
    await workspaceEpisode(inOrganization, await workspaceIn(organization.id), { role: 'OWNER' });
    // A fixture: the API refuses this deactivation, because it would orphan the workspace.
    await fixtureClient().query(
      `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      [inOrganization.episodeId],
    );

    expectMember(await run('remove', owner.token, organization.id, inWorkspace));
    expectMember(await run('remove', owner.token, organization.id, inOrganization));
  });
});

describe('the locks of a command on an organization episode', () => {
  it.each(['remove', 'deactivate', 'reactivate', 'leave'] as const)(
    "%s: the organization row, then exactly the workspaces of the subject's current episodes in ID order, all FOR UPDATE, once",
    async (command) => {
      const s = await scene();
      if (command === 'reactivate') {
        expectMember(await run('deactivate', s.owner.token, s.organization.id, s.subject));
      }
      const locks: LockEvent[] = [];
      useTransactionHooks({
        beforeLock: (event) => {
          if (event.label === `membership.${command}`) locks.push(event);
        },
      });

      const response = await run(command, s.owner.token, s.organization.id, s.subject);
      expect(response.status).toBe(command === 'leave' ? 204 : 200);

      const affected = [s.workspaces.owned, s.workspaces.joined, s.workspaces.suspended].sort();
      expect(
        locks.map(({ attempt, level, table, ids, mode }) => ({ attempt, level, table, ids, mode })),
      ).toEqual([
        {
          attempt: 1,
          level: 'organization',
          table: 'organizations',
          ids: [s.organization.id],
          mode: 'UPDATE',
        },
        { attempt: 1, level: 'workspace', table: 'workspaces', ids: affected, mode: 'UPDATE' },
      ]);
    },
  );
});

describe('the last owner counts only the organization of the command', () => {
  /**
   * Another organization in which the subject is the only active OWNER, or a MEMBER who is the
   * only effective OWNER of an ACTIVE workspace; returns its ID.
   */
  async function ownerElsewhere(subject: Actor, kind: 'organization' | 'workspace') {
    const organizationId = await insertOrganization(fixtureClient());
    const episodeId = await insertOrganizationMembership(fixtureClient(), {
      organizationId,
      userId: subject.userId,
      role: kind === 'organization' ? 'OWNER' : 'MEMBER',
    });
    if (kind === 'workspace') {
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId: await workspaceIn(organizationId),
        userId: subject.userId,
        organizationMembershipId: episodeId,
        role: 'OWNER',
      });
    }
    return organizationId;
  }

  it.each([
    ['remove', 'organization'],
    ['deactivate', 'organization'],
    ['leave', 'organization'],
    ['remove', 'workspace'],
    ['deactivate', 'workspace'],
    ['leave', 'workspace'],
  ] as const)(
    '%s succeeds here for a subject who is the only owner of the %s elsewhere, and the other organization is unchanged',
    async (command, kind) => {
      const { owner, organization } = await ownedOrganization();
      const subject = await actorIn(organization.id, 'member');
      const elsewhere = await ownerElsewhere(subject, kind);
      const before = await organizationSnapshot(elsewhere);

      const response = await run(command, owner.token, organization.id, subject);

      if (command === 'leave') expectDone(response, 204);
      else expectMember(response);
      expect(await organizationSnapshot(elsewhere)).toEqual(before);
      // Control: the same departure in the other organization is refused.
      expectError(
        await as(subject.token).post(`/organizations/${elsewhere}/leave`),
        'LAST_OWNER',
        409,
      );
    },
  );
});

it('never logs an email address, an organization name, a token or a cookie', () => {
  expectNoSecretLogged();
});
