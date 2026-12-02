// The time of every governance write through HTTP on real PostgreSQL: each write path is sent
// while a raw transaction holds the organization row FOR UPDATE, is proven to wait on it, and
// every timestamp it writes must be later than the holder's clock_timestamp() read just before
// COMMIT. now() is the transaction start, earlier than the wait, so a path stamped with it fails.
//
//   const { response, heldUntil } = await whileOrganizationHeld(organizationId, () => request);
//   await expectStampedAfter(heldUntil, [['closed_at', Prisma.sql`SELECT closed_at FROM ...`]]);
import type { Client } from 'pg';
import type { Response } from 'supertest';
import { waitUntilBlocked } from '../support/barrier';
import { insertInvitation } from '../support/fixtures';
import { Prisma } from '../../src/generated/prisma/client';
import {
  accept,
  actorIn,
  as,
  expectAcceptance,
  expectError,
  expectInvitation,
  expectMember,
  expectOrganization,
  expectWorkspaceMember,
  fakeEmail,
  fixtureClient,
  lockWaiterPid,
  openClient,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  uniqueName,
  useBarrier,
  verifiedAccount,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

interface Held {
  readonly response: Response;
  /** The holder's clock_timestamp() just before its COMMIT, as text (microseconds kept). */
  readonly heldUntil: string;
}

/**
 * Holds the organization row FOR UPDATE in a raw transaction, sends `request`, proves with
 * waitUntilBlocked that it waits behind the holder, runs `change` in the holder, reads the
 * holder's clock and commits.
 */
async function whileOrganizationHeld(
  organizationId: string,
  request: () => PromiseLike<Response>,
  change?: (holder: Client) => Promise<unknown>,
): Promise<Held> {
  const holder = await openClient();
  try {
    await holder.query('BEGIN');
    const { rows: self } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
    const pending = Promise.resolve(request());
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([self[0]?.pid]);
    await change?.(holder);
    const { rows: clock } = await holder.query<{ at: string }>(
      'SELECT clock_timestamp()::text AS at',
    );
    await holder.query('COMMIT');
    return { response: await pending, heldUntil: clock[0]?.at ?? '' };
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

/** A named scalar query that reads one timestamp the path wrote. */
type Stamp = readonly [name: string, query: Prisma.Sql];

/** Every stamp is present and later than `heldUntil`; a missing one counts as earlier. */
async function expectStampedAfter(heldUntil: string, stamps: readonly Stamp[]): Promise<void> {
  const values = Prisma.join(
    stamps.map(([name, query]) => Prisma.sql`(${name}::text, (${query}))`),
  );
  const rows = await testDb().prisma.$queryRaw<{ name: string; after: boolean | null }[]>`
    SELECT name, at > ${heldUntil}::timestamptz AS after
      FROM (VALUES ${values}) AS s(name, at)`;
  expect(Object.fromEntries(rows.map((row) => [row.name, row.after === true]))).toEqual(
    Object.fromEntries(stamps.map(([name]) => [name, true])),
  );
}

describe('organization metadata', () => {
  it('stamps an update after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).patch(`/organizations/${organization.id}`).send({ name: uniqueName() }),
    );
    expectOrganization(response, 200);
    await expectStampedAfter(heldUntil, [
      [
        'organizations.updated_at',
        Prisma.sql`SELECT updated_at FROM organizations WHERE id = ${organization.id}::uuid`,
      ],
    ]);
  });
});

/** Timestamps of one row, by ID. */
function rowStamps(table: string, id: string, columns: readonly string[]): Stamp[] {
  return columns.map((column) => [
    `${table}.${column}`,
    Prisma.sql`SELECT ${Prisma.raw(column)} FROM ${Prisma.raw(table)} WHERE id = ${id}::uuid`,
  ]);
}

/** Both timestamps of the episode's one event of `type`. */
function eventStamps(
  episode: 'organization_membership_id' | 'workspace_membership_id',
  episodeId: string,
  type: string,
): Stamp[] {
  return ['occurred_at', 'created_at'].map((column) => [
    `${episode} ${type}.${column}`,
    Prisma.sql`SELECT ${Prisma.raw(column)} FROM membership_events
                WHERE ${Prisma.raw(episode)} = ${episodeId}::uuid
                  AND event_type = ${type}::membership_event_type`,
  ]);
}

async function organizationEpisodeId(organizationId: string, userId: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM organization_memberships
     WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
       AND status <> 'ENDED'`;
  if (row === undefined) throw new Error('No current organization episode.');
  return row.id;
}

async function workspaceEpisodeId(workspaceId: string, userId: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM workspace_memberships
     WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
       AND status <> 'ENDED'`;
  if (row === undefined) throw new Error('No current workspace episode.');
  return row.id;
}

const SEVEN_DAYS = 7 * 24 * 3600;

const issue = (token: string, organizationId: string, email: string, role = 'MEMBER') =>
  as(token).post(`/organizations/${organizationId}/invitations`).send({ email, role });

const issueInWorkspace = (token: string, workspaceId: string, email: string, role = 'MEMBER') =>
  as(token).post(`/workspaces/${workspaceId}/invitations`).send({ email, role });

describe('invitations', () => {
  it('stamps an issue after the organization lock it waited for, and it expires exactly seven days after its creation', async () => {
    const { owner, organization } = await ownedOrganization();
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      issue(owner.token, organization.id, fakeEmail()),
    );
    const invitation = expectInvitation(response, 201);
    await expectStampedAfter(
      heldUntil,
      rowStamps('invitations', invitation.id, ['created_at', 'expires_at']),
    );
    const [row] = await testDb().prisma.$queryRaw<{ exact: boolean }[]>`
      SELECT expires_at - created_at = make_interval(secs => ${SEVEN_DAYS}) AS exact
        FROM invitations WHERE id = ${invitation.id}::uuid`;
    expect(row?.exact).toBe(true);
  });

  it('stamps the EXPIRED mark of a pending invitation past its expiry and its replacement', async () => {
    const { owner, organization } = await ownedOrganization();
    const email = fakeEmail();
    const old = expectInvitation(await issue(owner.token, organization.id, email), 201);
    await testDb().prisma.$executeRaw`
      UPDATE invitations
         SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day'
       WHERE id = ${old.id}::uuid`;
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      issue(owner.token, organization.id, email),
    );
    const replacement = expectInvitation(response, 201);
    await expectStampedAfter(heldUntil, [
      ...rowStamps('invitations', old.id, ['closed_at']),
      ...rowStamps('invitations', replacement.id, ['created_at', 'expires_at']),
    ]);
  });

  it('stamps a cancel after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, fakeEmail()),
      201,
    );
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`/organizations/${organization.id}/invitations/${invitation.id}/cancel`),
    );
    expectInvitation(response, 200);
    await expectStampedAfter(heldUntil, rowStamps('invitations', invitation.id, ['closed_at']));
  });

  it('stamps a resend, the superseded row and its replacement, after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const old = expectInvitation(await issue(owner.token, organization.id, fakeEmail()), 201);
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`/organizations/${organization.id}/invitations/${old.id}/resend`),
    );
    const replacement = expectInvitation(response, 201);
    await expectStampedAfter(heldUntil, [
      ...rowStamps('invitations', old.id, ['closed_at']),
      ...rowStamps('invitations', replacement.id, ['created_at', 'expires_at']),
    ]);
  });
});

describe('acceptance at organization scope', () => {
  it('stamps a join after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, invitee.email),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      accept(invitee.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('JOINED');
    const episodeId = await organizationEpisodeId(organization.id, invitee.userId);
    await expectStampedAfter(heldUntil, [
      ...rowStamps('invitations', invitation.id, ['accepted_at']),
      ...rowStamps('organization_memberships', episodeId, ['joined_at', 'created_at']),
      ...eventStamps('organization_membership_id', episodeId, 'JOINED'),
    ]);
  });

  it('stamps a promotion after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, member.email, 'OWNER'),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      accept(member.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('PROMOTED');
    await expectStampedAfter(heldUntil, [
      ...rowStamps('invitations', invitation.id, ['accepted_at']),
      ...eventStamps('organization_membership_id', member.episodeId ?? '', 'PROMOTED_TO_OWNER'),
    ]);
  });

  it('stamps the INVALIDATED mark of an inviter deactivated while the acceptance waits', async () => {
    const { organization } = await ownedOrganization();
    const inviter = await actorIn(organization.id, 'owner');
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await issue(inviter.token, organization.id, invitee.email),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, heldUntil } = await whileOrganizationHeld(
      organization.id,
      () => accept(invitee.token, token),
      (holder) =>
        holder.query(
          `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
            WHERE id = $1`,
          [inviter.episodeId],
        ),
    );
    expectError(response, 'TOKEN_INVALID', 400);
    await expectStampedAfter(heldUntil, rowStamps('invitations', invitation.id, ['closed_at']));
  });

  it('answers 400 to an acceptance during whose wait the invitation expired', async () => {
    const { owner, organization } = await ownedOrganization();
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, invitee.email),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response } = await whileOrganizationHeld(
      organization.id,
      () => accept(invitee.token, token),
      (holder) =>
        holder.query('UPDATE invitations SET expires_at = clock_timestamp() WHERE id = $1', [
          invitation.id,
        ]),
    );
    expectError(response, 'TOKEN_INVALID', 400);
    const [row] = await testDb().prisma.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM invitations WHERE id = ${invitation.id}::uuid`;
    expect(row?.status).toBe('PENDING');
    expect(
      await testDb().prisma.$queryRaw`
        SELECT id FROM organization_memberships
         WHERE organization_id = ${organization.id}::uuid AND user_id = ${invitee.userId}::uuid`,
    ).toEqual([]);
  });

  it('an acceptance that waited records PROMOTED_TO_OWNER after the JOINED it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const invitee = await verifiedAccount();
    const asOwner = expectInvitation(
      await issue(owner.token, organization.id, invitee.email, 'OWNER'),
      201,
    );
    const asMember = expectInvitation(
      await issue(owner.token, organization.id, invitee.email),
      201,
    );
    const barrier = useBarrier();
    const ownerAcceptance = barrier.checkpoint('the OWNER acceptance has begun', 'beforeLock', {
      label: 'invitation.accept',
      level: 'organization',
    });

    const promoting = accept(invitee.token, await tokenOfInvitation(asOwner.id)).then(
      (response) => response,
    );
    await ownerAcceptance.reached;
    expect(
      expectAcceptance(await accept(invitee.token, await tokenOfInvitation(asMember.id))).outcome,
    ).toBe('JOINED');
    ownerAcceptance.release();
    expect(expectAcceptance(await promoting).outcome).toBe('PROMOTED');

    const episodeId = await organizationEpisodeId(organization.id, invitee.userId);
    const events = await testDb().prisma.$queryRaw<{ type: string }[]>`
      SELECT event_type::text AS type FROM membership_events
       WHERE organization_membership_id = ${episodeId}::uuid ORDER BY occurred_at`;
    expect(events.map((event) => event.type)).toEqual(['JOINED', 'PROMOTED_TO_OWNER']);
    const [order] = await testDb().prisma.$queryRaw<{ after: boolean }[]>`
      SELECT i.accepted_at > m.joined_at AS after
        FROM invitations i, organization_memberships m
       WHERE i.id = ${asOwner.id}::uuid AND m.id = ${episodeId}::uuid`;
    expect(order?.after).toBe(true);
  });
});

describe('acceptance at workspace scope', () => {
  it('stamps a join, with the organization episode it creates, after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await issueInWorkspace(owner.token, workspaceId, invitee.email),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      accept(invitee.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('JOINED');
    const organizationEpisode = await organizationEpisodeId(organization.id, invitee.userId);
    const workspaceEpisode = await workspaceEpisodeId(workspaceId, invitee.userId);
    await expectStampedAfter(heldUntil, [
      ...rowStamps('invitations', invitation.id, ['accepted_at']),
      ...rowStamps('organization_memberships', organizationEpisode, ['joined_at', 'created_at']),
      ...eventStamps('organization_membership_id', organizationEpisode, 'JOINED'),
      ...rowStamps('workspace_memberships', workspaceEpisode, [
        'joined_at',
        'updated_at',
        'created_at',
      ]),
      ...eventStamps('workspace_membership_id', workspaceEpisode, 'JOINED'),
    ]);
  });

  it('stamps a promotion after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    const member = await workspaceActorIn(workspaceId, organization.id, 'workspace member');
    const invitation = expectInvitation(
      await issueInWorkspace(owner.token, workspaceId, member.email, 'OWNER'),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      accept(member.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('PROMOTED');
    const episodeId = member.workspaceEpisodeId ?? '';
    await expectStampedAfter(heldUntil, [
      ...rowStamps('invitations', invitation.id, ['accepted_at']),
      ...rowStamps('workspace_memberships', episodeId, ['updated_at']),
      ...eventStamps('workspace_membership_id', episodeId, 'PROMOTED_TO_OWNER'),
    ]);
  });

  it('stamps the activation of a pending workspace after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId, 'PENDING_ACTIVATION');
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await issueInWorkspace(owner.token, workspaceId, invitee.email, 'OWNER'),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      accept(invitee.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('JOINED');
    await expectStampedAfter(
      heldUntil,
      rowStamps('workspaces', workspaceId, ['activated_at', 'updated_at']),
    );
  });
});

/**
 * A member of the organization with an ACTIVE workspace episode and a pending invitation of
 * that workspace they issued, which a command that takes their episode out of ACTIVE marks
 * INVALIDATED.
 */
async function subjectIn(organizationId: string, ownerUserId: string) {
  const workspaceId = await workspaceIn(organizationId, ownerUserId);
  const subject = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const invitationId = await insertInvitation(fixtureClient(), {
    organizationId,
    workspaceId,
    inviterUserId: subject.userId,
  });
  return {
    workspaceId,
    subject,
    episodeId: subject.episodeId ?? '',
    workspaceEpisodeId: subject.workspaceEpisodeId ?? '',
    invitationId,
  };
}

describe('organization membership commands', () => {
  it.each(['remove', 'leave'] as const)(
    'stamps a %s, its cascade and its invalidation after the organization lock it waited for',
    async (command) => {
      const { owner, organization } = await ownedOrganization();
      const { subject, episodeId, workspaceEpisodeId, invitationId } = await subjectIn(
        organization.id,
        owner.userId,
      );
      const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
        command === 'remove'
          ? as(owner.token).post(`/organizations/${organization.id}/members/${episodeId}/remove`)
          : as(subject.token).post(`/organizations/${organization.id}/leave`),
      );
      if (command === 'remove') expectMember(response);
      else expect(response.status).toBe(204);
      await expectStampedAfter(heldUntil, [
        ...rowStamps('organization_memberships', episodeId, ['ended_at']),
        ...eventStamps(
          'organization_membership_id',
          episodeId,
          command === 'remove' ? 'REMOVED' : 'LEFT',
        ),
        ...rowStamps('workspace_memberships', workspaceEpisodeId, ['ended_at', 'updated_at']),
        ...eventStamps('workspace_membership_id', workspaceEpisodeId, 'ENDED_BY_ORGANIZATION'),
        ...rowStamps('invitations', invitationId, ['closed_at']),
      ]);
    },
  );

  it('stamps a deactivation and its invalidation after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const { episodeId, invitationId } = await subjectIn(organization.id, owner.userId);
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`/organizations/${organization.id}/members/${episodeId}/deactivate`),
    );
    expectMember(response);
    await expectStampedAfter(heldUntil, [
      ...rowStamps('organization_memberships', episodeId, ['deactivated_at']),
      ...eventStamps('organization_membership_id', episodeId, 'DEACTIVATED'),
      ...rowStamps('invitations', invitationId, ['closed_at']),
    ]);
  });

  it('stamps a reactivation after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const { episodeId } = await subjectIn(organization.id, owner.userId);
    const path = `/organizations/${organization.id}/members/${episodeId}`;
    expectMember(await as(owner.token).post(`${path}/deactivate`));
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`${path}/reactivate`),
    );
    expectMember(response);
    await expectStampedAfter(
      heldUntil,
      eventStamps('organization_membership_id', episodeId, 'REACTIVATED'),
    );
  });
});

describe('workspace membership commands', () => {
  it.each(['remove', 'leave'] as const)(
    'stamps a %s and its invalidation after the organization lock it waited for',
    async (command) => {
      const { owner, organization } = await ownedOrganization();
      const { workspaceId, subject, workspaceEpisodeId, invitationId } = await subjectIn(
        organization.id,
        owner.userId,
      );
      const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
        command === 'remove'
          ? as(owner.token).post(`/workspaces/${workspaceId}/members/${workspaceEpisodeId}/remove`)
          : as(subject.token).post(`/workspaces/${workspaceId}/leave`),
      );
      if (command === 'remove') expectWorkspaceMember(response);
      else expect(response.status).toBe(204);
      await expectStampedAfter(heldUntil, [
        ...rowStamps('workspace_memberships', workspaceEpisodeId, ['ended_at', 'updated_at']),
        ...eventStamps(
          'workspace_membership_id',
          workspaceEpisodeId,
          command === 'remove' ? 'REMOVED' : 'LEFT',
        ),
        ...rowStamps('invitations', invitationId, ['closed_at']),
      ]);
    },
  );

  it('stamps a deactivation and its invalidation after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const { workspaceId, workspaceEpisodeId, invitationId } = await subjectIn(
      organization.id,
      owner.userId,
    );
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`/workspaces/${workspaceId}/members/${workspaceEpisodeId}/deactivate`),
    );
    expectWorkspaceMember(response);
    await expectStampedAfter(heldUntil, [
      ...rowStamps('workspace_memberships', workspaceEpisodeId, ['deactivated_at', 'updated_at']),
      ...eventStamps('workspace_membership_id', workspaceEpisodeId, 'DEACTIVATED'),
      ...rowStamps('invitations', invitationId, ['closed_at']),
    ]);
  });

  it('stamps a reactivation after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const { workspaceId, workspaceEpisodeId } = await subjectIn(organization.id, owner.userId);
    const path = `/workspaces/${workspaceId}/members/${workspaceEpisodeId}`;
    expectWorkspaceMember(await as(owner.token).post(`${path}/deactivate`));
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`${path}/reactivate`),
    );
    expectWorkspaceMember(response);
    await expectStampedAfter(heldUntil, [
      ...rowStamps('workspace_memberships', workspaceEpisodeId, ['updated_at']),
      ...eventStamps('workspace_membership_id', workspaceEpisodeId, 'REACTIVATED'),
    ]);
  });
});
