// The time of every governance write through HTTP on real PostgreSQL: each write path is sent
// while a raw transaction holds the organization row FOR UPDATE, is proven to wait on it, and is
// held there until its transaction is HOLD_MS old by the database clock. Every timestamp it
// writes must then be more than MARGIN_MS after its transaction began: now() is that start, so a
// path stamped with it fails every time. The margins are database-clock comparisons, never
// sleeps, and are wide because the wall clock of a loaded test host can step back (21 ms seen).
//
//   const { response, waitedFrom } = await whileOrganizationHeld(organizationId, () => request);
//   await expectStampedAfter(waitedFrom, [['closed_at', Prisma.sql`SELECT closed_at FROM ...`]]);
import type { Client } from 'pg';
import type { Response } from 'supertest';
import { waitUntilBlocked } from '../support/barrier';
import { insertInvitation } from '../support/fixtures';
import { Prisma } from '../../src/generated/prisma/client';
import {
  accept,
  actorIn,
  as,
  createdWorkspace,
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

/** How long a waiting write is held, by the database clock. */
const HOLD_MS = 300;
/** How far after its transaction start a held write's timestamps must be. */
const MARGIN_MS = 150;

interface Held {
  readonly response: Response;
  /** The waiting transaction's start (its now()), as text: microseconds kept. */
  readonly waitedFrom: string;
}

/** Polls PostgreSQL until its clock is at least `ms` past `since`; the query is the evidence. */
async function untilDatabaseClockPasses(since: string, ms: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await testDb().prisma.$queryRaw<{ passed: boolean }[]>`
      SELECT clock_timestamp() - ${since}::timestamptz >= make_interval(secs => ${ms / 1000})
             AS passed`;
    if (row?.passed === true) return;
    if (Date.now() > deadline) throw new Error('The database clock never passed the mark.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Holds the organization row FOR UPDATE in a raw transaction, sends `request`, proves with
 * waitUntilBlocked that it waits behind the holder, keeps it waiting until its transaction is
 * HOLD_MS old, runs `change` in the holder and commits.
 */
async function whileOrganizationHeld(
  organizationId: string,
  request: () => PromiseLike<Response>,
  change?: (holder: Client, waitedFrom: string) => Promise<unknown>,
): Promise<Held> {
  const holder = await openClient();
  try {
    await holder.query('BEGIN');
    const { rows: self } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
    const pending = Promise.resolve(request());
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.blockingPids).toEqual([self[0]?.pid]);
    const [start] = await testDb().prisma.$queryRaw<{ at: string }[]>`
      SELECT xact_start::text AS at FROM pg_stat_activity WHERE pid = ${waiter}`;
    const waitedFrom = start?.at ?? '';
    await untilDatabaseClockPasses(waitedFrom, HOLD_MS);
    await change?.(holder, waitedFrom);
    await holder.query('COMMIT');
    return { response: await pending, waitedFrom };
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

/** A named scalar query that reads one timestamp the path wrote. */
type Stamp = readonly [name: string, query: Prisma.Sql];

/**
 * Every stamp is present and more than MARGIN_MS after `waitedFrom`; a missing one counts as
 * earlier. A stamp that is not is reported with both values, so a failure shows by how much.
 * Every stamp but an expiry is the same value: a write reads the clock once.
 */
async function expectStampedAfter(waitedFrom: string, stamps: readonly Stamp[]): Promise<void> {
  const values = Prisma.join(
    stamps.map(([name, query]) => Prisma.sql`(${name}::text, (${query}))`),
  );
  const rows = await testDb().prisma.$queryRaw<
    { name: string; after: boolean | null; at: string | null }[]
  >`
    SELECT name,
           at - ${waitedFrom}::timestamptz > make_interval(secs => ${MARGIN_MS / 1000}) AS after,
           at::text AS at
      FROM (VALUES ${values}) AS s(name, at)`;
  expect(
    Object.fromEntries(
      rows.map((row) => [
        row.name,
        row.after === true ||
          `${row.at ?? 'missing'} is not ${String(MARGIN_MS)} ms after ${waitedFrom}`,
      ]),
    ),
  ).toEqual(Object.fromEntries(stamps.map(([name]) => [name, true])));
  const times = await testDb().prisma.$queryRaw<{ at: string }[]>`
    SELECT DISTINCT at::text AS at FROM (VALUES ${values}) AS s(name, at)
     WHERE name NOT LIKE '%.expires_at'`;
  expect(times).toHaveLength(1);
}

describe('organization metadata', () => {
  it('stamps an update after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).patch(`/organizations/${organization.id}`).send({ name: uniqueName() }),
    );
    expectOrganization(response, 200);
    await expectStampedAfter(waitedFrom, [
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

/** A change for whileOrganizationHeld: the invitation expires after the waiting write began. */
const expireAfterWaitBegan = (invitationId: string) => (holder: Client, waitedFrom: string) =>
  holder.query(
    `UPDATE invitations SET expires_at = $2::timestamptz + make_interval(secs => $3)
      WHERE id = $1`,
    [invitationId, waitedFrom, MARGIN_MS / 1000],
  );

async function invitationStatuses(organizationId: string): Promise<Record<string, string>> {
  const rows = await testDb().prisma.$queryRaw<{ id: string; status: string }[]>`
    SELECT id, status::text AS status FROM invitations
     WHERE organization_id = ${organizationId}::uuid`;
  return Object.fromEntries(rows.map((row) => [row.id, row.status]));
}

describe.each(['organization', 'workspace'] as const)('invitations at %s scope', (scope) => {
  /** An organization with its owner, who issues at `scope`, and the scope's invitations path. */
  async function scoped() {
    const { owner, organization } = await ownedOrganization();
    const base =
      scope === 'organization'
        ? `/organizations/${organization.id}/invitations`
        : `/workspaces/${await workspaceIn(organization.id, owner.userId)}/invitations`;
    const issueHere = (email: string) => as(owner.token).post(base).send({ email, role: 'MEMBER' });
    return { owner, organization, base, issueHere };
  }

  it('stamps an issue after the organization lock it waited for, and it expires exactly seven days after its creation', async () => {
    const { organization, issueHere } = await scoped();
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      issueHere(fakeEmail()),
    );
    const invitation = expectInvitation(response, 201);
    await expectStampedAfter(
      waitedFrom,
      rowStamps('invitations', invitation.id, ['created_at', 'expires_at']),
    );
    const [row] = await testDb().prisma.$queryRaw<{ exact: boolean }[]>`
      SELECT expires_at - created_at = make_interval(secs => ${SEVEN_DAYS}) AS exact
        FROM invitations WHERE id = ${invitation.id}::uuid`;
    expect(row?.exact).toBe(true);
  });

  it('stamps the EXPIRED mark of a pending invitation past its expiry and its replacement', async () => {
    const { organization, issueHere } = await scoped();
    const email = fakeEmail();
    const old = expectInvitation(await issueHere(email), 201);
    await testDb().prisma.$executeRaw`
      UPDATE invitations
         SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day'
       WHERE id = ${old.id}::uuid`;
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      issueHere(email),
    );
    const replacement = expectInvitation(response, 201);
    await expectStampedAfter(waitedFrom, [
      ...rowStamps('invitations', old.id, ['closed_at']),
      ...rowStamps('invitations', replacement.id, ['created_at', 'expires_at']),
    ]);
  });

  it('stamps a cancel after the organization lock it waited for', async () => {
    const { owner, organization, base, issueHere } = await scoped();
    const invitation = expectInvitation(await issueHere(fakeEmail()), 201);
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`${base}/${invitation.id}/cancel`),
    );
    expectInvitation(response, 200);
    await expectStampedAfter(waitedFrom, rowStamps('invitations', invitation.id, ['closed_at']));
  });

  it('stamps a resend, the superseded row and its replacement, after the organization lock it waited for', async () => {
    const { owner, organization, base, issueHere } = await scoped();
    const old = expectInvitation(await issueHere(fakeEmail()), 201);
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`${base}/${old.id}/resend`),
    );
    const replacement = expectInvitation(response, 201);
    await expectStampedAfter(waitedFrom, [
      ...rowStamps('invitations', old.id, ['closed_at']),
      ...rowStamps('invitations', replacement.id, ['created_at', 'expires_at']),
    ]);
  });

  it('marks a pending invitation that expired while the issue waited EXPIRED and issues a replacement', async () => {
    const { organization, issueHere } = await scoped();
    const email = fakeEmail();
    const old = expectInvitation(await issueHere(email), 201);
    const { response, waitedFrom } = await whileOrganizationHeld(
      organization.id,
      () => issueHere(email),
      expireAfterWaitBegan(old.id),
    );
    const replacement = expectInvitation(response, 201);
    expect(await invitationStatuses(organization.id)).toEqual({
      [old.id]: 'EXPIRED',
      [replacement.id]: 'PENDING',
    });
    await expectStampedAfter(waitedFrom, [
      ...rowStamps('invitations', old.id, ['closed_at']),
      ...rowStamps('invitations', replacement.id, ['created_at', 'expires_at']),
    ]);
  });

  it.each(['cancel', 'resend'] as const)(
    'answers 404 to a %s during whose wait the invitation expired, and writes nothing',
    async (command) => {
      const { owner, organization, base, issueHere } = await scoped();
      const invitation = expectInvitation(await issueHere(fakeEmail()), 201);
      const { response } = await whileOrganizationHeld(
        organization.id,
        () => as(owner.token).post(`${base}/${invitation.id}/${command}`),
        expireAfterWaitBegan(invitation.id),
      );
      expectError(response, 'NOT_FOUND', 404);
      expect(await invitationStatuses(organization.id)).toEqual({ [invitation.id]: 'PENDING' });
    },
  );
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      accept(invitee.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('JOINED');
    const episodeId = await organizationEpisodeId(organization.id, invitee.userId);
    await expectStampedAfter(waitedFrom, [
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      accept(member.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('PROMOTED');
    await expectStampedAfter(waitedFrom, [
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
    const { response, waitedFrom } = await whileOrganizationHeld(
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
    await expectStampedAfter(waitedFrom, rowStamps('invitations', invitation.id, ['closed_at']));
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
      // Between the acceptance's transaction start and the time it takes after the lock.
      (holder, waitedFrom) =>
        holder.query(
          `UPDATE invitations SET expires_at = $2::timestamptz + make_interval(secs => $3)
            WHERE id = $1`,
          [invitation.id, waitedFrom, MARGIN_MS / 1000],
        ),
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
    const [joined] = await testDb().prisma.$queryRaw<{ at: string }[]>`
      SELECT joined_at::text AS at FROM organization_memberships
       WHERE organization_id = ${organization.id}::uuid AND user_id = ${invitee.userId}::uuid`;
    // The held acceptance began before the join; it goes on only well after it by the database
    // clock, so a step back of the clock cannot reorder the two.
    await untilDatabaseClockPasses(joined?.at ?? '', MARGIN_MS);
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      accept(invitee.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('JOINED');
    const organizationEpisode = await organizationEpisodeId(organization.id, invitee.userId);
    const workspaceEpisode = await workspaceEpisodeId(workspaceId, invitee.userId);
    await expectStampedAfter(waitedFrom, [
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      accept(member.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('PROMOTED');
    const episodeId = member.workspaceEpisodeId ?? '';
    await expectStampedAfter(waitedFrom, [
      ...rowStamps('invitations', invitation.id, ['accepted_at']),
      ...rowStamps('workspace_memberships', episodeId, ['updated_at']),
      ...eventStamps('workspace_membership_id', episodeId, 'PROMOTED_TO_OWNER'),
    ]);
  });

  it('stamps the activation of a pending workspace after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = (await createdWorkspace(owner.token, organization.id)).id;
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await issueInWorkspace(owner.token, workspaceId, invitee.email, 'OWNER'),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      accept(invitee.token, token),
    );
    expect(expectAcceptance(response).outcome).toBe('JOINED');
    await expectStampedAfter(
      waitedFrom,
      rowStamps('workspaces', workspaceId, ['activated_at', 'updated_at']),
    );
  });

  it('stamps the INVALIDATED mark of a Workspace Owner inviter deactivated while the acceptance waits', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    const inviter = await workspaceActorIn(workspaceId, organization.id, 'workspace owner');
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await issueInWorkspace(inviter.token, workspaceId, invitee.email),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const { response, waitedFrom } = await whileOrganizationHeld(
      organization.id,
      () => accept(invitee.token, token),
      (holder) =>
        holder.query(
          `UPDATE workspace_memberships
              SET status = 'DEACTIVATED', deactivated_at = now(), updated_at = now()
            WHERE id = $1`,
          [inviter.workspaceEpisodeId],
        ),
    );
    expectError(response, 'TOKEN_INVALID', 400);
    await expectStampedAfter(waitedFrom, rowStamps('invitations', invitation.id, ['closed_at']));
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
      const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
        command === 'remove'
          ? as(owner.token).post(`/organizations/${organization.id}/members/${episodeId}/remove`)
          : as(subject.token).post(`/organizations/${organization.id}/leave`),
      );
      if (command === 'remove') expectMember(response);
      else expect(response.status).toBe(204);
      await expectStampedAfter(waitedFrom, [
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`/organizations/${organization.id}/members/${episodeId}/deactivate`),
    );
    expectMember(response);
    await expectStampedAfter(waitedFrom, [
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`${path}/reactivate`),
    );
    expectMember(response);
    await expectStampedAfter(
      waitedFrom,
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
      const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
        command === 'remove'
          ? as(owner.token).post(`/workspaces/${workspaceId}/members/${workspaceEpisodeId}/remove`)
          : as(subject.token).post(`/workspaces/${workspaceId}/leave`),
      );
      if (command === 'remove') expectWorkspaceMember(response);
      else expect(response.status).toBe(204);
      await expectStampedAfter(waitedFrom, [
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`/workspaces/${workspaceId}/members/${workspaceEpisodeId}/deactivate`),
    );
    expectWorkspaceMember(response);
    await expectStampedAfter(waitedFrom, [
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
    const { response, waitedFrom } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).post(`${path}/reactivate`),
    );
    expectWorkspaceMember(response);
    await expectStampedAfter(waitedFrom, [
      ...rowStamps('workspace_memberships', workspaceEpisodeId, ['updated_at']),
      ...eventStamps('workspace_membership_id', workspaceEpisodeId, 'REACTIVATED'),
    ]);
  });
});
