// Organization invitation acceptance and the invited person's list through HTTP on real
// PostgreSQL: one answer for every dead token, so it reveals nothing, the address check (FR-02), the
// inviter's authority checked again with its INVALIDATED mark committed (FR-02), a new episode
// or a promotion in place by the recipient's current episode (D-20, V-01), the locks of System
// Design §4.8.3 with acceptance forced to queue behind a cancel and behind another acceptance,
// a state change between the unlocked read and the lock, the rate limit and the log events.
import { myInvitationSchema, paginatedEnvelopeSchema } from '@workaholyx/contracts';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertInvitation,
  insertOrganizationMembership,
  insertWorkspace,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  accept,
  account,
  actorIn,
  api,
  as,
  episodesOf,
  eventsOf,
  expectAcceptance,
  expectError,
  expectFields,
  expectInvitation,
  expectLimited,
  expectNoSecretLogged,
  expectOrganization,
  fakeEmail,
  fixtureClient,
  giveDerivedToken,
  idleInTransactionPid,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  useBarrier,
  useTransactionHooks,
  verifiedAccount,
  WARN,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const pageOfMine = paginatedEnvelopeSchema(myInvitationSchema);

// Well-formed, and no invitation's verifier is the SHA-256 of it.
const UNKNOWN_TOKEN = 'A'.repeat(43);

function issue(sessionToken: string, organizationId: string, email: string, role = 'MEMBER') {
  return as(sessionToken)
    .post(`/organizations/${organizationId}/invitations`)
    .send({ email, role });
}

const cancel = (sessionToken: string, organizationId: string, invitationId: string) =>
  as(sessionToken).post(`/organizations/${organizationId}/invitations/${invitationId}/cancel`);

const resend = (sessionToken: string, organizationId: string, invitationId: string) =>
  as(sessionToken).post(`/organizations/${organizationId}/invitations/${invitationId}/resend`);

/** An organization, its owner, a verified invitee and a pending invitation issued to it. */
async function invited(role = 'MEMBER') {
  const { owner, organization } = await ownedOrganization();
  const invitee = await verifiedAccount();
  const invitation = expectInvitation(
    await issue(owner.token, organization.id, invitee.email, role),
    201,
  );
  return {
    owner,
    organization,
    invitee,
    invitation,
    token: await tokenOfInvitation(invitation.id),
  };
}

interface InvitationState {
  readonly status: string;
  readonly acceptedByUserId: string | null;
  readonly accepted: boolean;
  readonly closed: boolean;
}

async function stateOf(invitationId: string): Promise<InvitationState | undefined> {
  const [row] = await testDb().prisma.$queryRaw<InvitationState[]>`
    SELECT status::text AS status, accepted_by_user_id AS "acceptedByUserId",
           accepted_at IS NOT NULL AS accepted, closed_at IS NOT NULL AS closed
      FROM invitations WHERE id = ${invitationId}::uuid`;
  return row;
}

const PENDING: InvitationState = {
  status: 'PENDING',
  acceptedByUserId: null,
  accepted: false,
  closed: false,
};

/** Whether `pid` holds the tuple lock of a row of `organizations`: it queues on that row. */
async function waitsOnOrganizationRow(pid: number): Promise<boolean> {
  const [row] = await testDb().prisma.$queryRaw<{ waits: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_locks
       WHERE pid = ${pid} AND locktype = 'tuple' AND relation = 'organizations'::regclass
    ) AS waits`;
  return row?.waits === true;
}

/** Every field of an acceptance log line: IDs and an outcome, nothing a user typed. */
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
].sort();

describe('POST /invitations/accept', () => {
  it.each(['MEMBER', 'OWNER'])(
    'joins with the %s role: one episode naming the invitation, one JOINED event, the invitation ACCEPTED',
    async (role) => {
      const { organization, invitee, invitation, token } = await invited(role);
      const mark = logMark();

      expect(expectAcceptance(await accept(invitee.token, token))).toEqual({
        organizationId: organization.id,
        workspaceId: null,
        role,
        outcome: 'JOINED',
      });

      const episodes = await episodesOf(organization.id, invitee.userId);
      expect(episodes).toEqual([
        expect.objectContaining({
          role,
          status: 'ACTIVE',
          endReason: null,
          acceptedInvitationId: invitation.id,
          deactivatedAt: null,
          endedAt: null,
        }),
      ]);
      expect(await eventsOf(episodes[0]?.id ?? '')).toEqual([
        { eventType: 'JOINED', actorUserId: invitee.userId, invitationId: null },
      ]);
      // ERD Invitation: closedAt marks cancellation, supersession, invalidation and expiry only.
      expect(await stateOf(invitation.id)).toEqual({
        status: 'ACCEPTED',
        acceptedByUserId: invitee.userId,
        accepted: true,
        closed: false,
      });
      const read = expectOrganization(
        await as(invitee.token).get(`/organizations/${organization.id}`),
        200,
      );
      expect(read.membership).toMatchObject({ id: episodes[0]?.id, role, status: 'ACTIVE' });

      const lines = logged('invitation.accept', mark);
      expect(lines).toHaveLength(1);
      expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
      expect(lines[0]).toMatchObject({
        level: INFO,
        outcome: 'JOINED',
        userId: invitee.userId,
        organizationId: organization.id,
        invitationId: invitation.id,
      });
    },
  );

  it('answers the same token again with 400 TOKEN_INVALID and grants nothing more', async () => {
    const { organization, invitee, invitation, token } = await invited();
    expectAcceptance(await accept(invitee.token, token));
    const episodes = await episodesOf(organization.id, invitee.userId);
    const mark = logMark();

    expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);

    expect(await episodesOf(organization.id, invitee.userId)).toEqual(episodes);
    expect(await eventsOf(episodes[0]?.id ?? '')).toHaveLength(1);
    expect(logged('invitation.accept', mark)).toMatchObject([
      {
        level: WARN,
        outcome: 'TOKEN_INVALID',
        userId: invitee.userId,
        organizationId: organization.id,
        invitationId: invitation.id,
      },
    ]);
  });

  it('answers every dead token with one identical 400 and changes nothing', async () => {
    const { owner, organization } = await ownedOrganization();
    const invitee = await verifiedAccount();
    const issued = async (role = 'MEMBER') => {
      const invitation = expectInvitation(
        await issue(owner.token, organization.id, invitee.email, role),
        201,
      );
      return { id: invitation.id, token: await tokenOfInvitation(invitation.id) };
    };
    const tokens: Record<string, string> = { unknown: UNKNOWN_TOKEN };

    const cancelled = await issued();
    expectInvitation(await cancel(owner.token, organization.id, cancelled.id), 200);
    tokens.cancelled = cancelled.token;
    const superseded = await issued();
    const replacement = expectInvitation(
      await resend(owner.token, organization.id, superseded.id),
      201,
    );
    expectInvitation(await cancel(owner.token, organization.id, replacement.id), 200);
    tokens.superseded = superseded.token;
    const invalidated = await issued();
    await fixtureClient().query(
      "UPDATE invitations SET status = 'INVALIDATED', closed_at = now() WHERE id = $1",
      [invalidated.id],
    );
    tokens.invalidated = invalidated.token;
    const expired = await issued();
    await fixtureClient().query(
      "UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1",
      [expired.id],
    );
    tokens.expired = expired.token;
    const accepted = await issued('OWNER');
    expectAcceptance(await accept(invitee.token, accepted.token));
    tokens.accepted = accepted.token;
    const stored = () =>
      testDb().prisma.$queryRaw`
        SELECT id, status::text, accepted_at, closed_at, expires_at FROM invitations
         WHERE organization_id = ${organization.id}::uuid ORDER BY id`;
    const before = await stored();
    const episodes = await episodesOf(organization.id, invitee.userId);

    const bodies: Record<string, unknown> = {};
    for (const [name, token] of Object.entries(tokens)) {
      const response = await accept(invitee.token, token);
      expectError(response, 'TOKEN_INVALID', 400);
      bodies[name] = response.body;
    }

    for (const body of Object.values(bodies)) expect(body).toEqual(bodies.unknown);
    // An expired PENDING row stays as it is: only an issue marks it EXPIRED (ERD §5.2).
    expect(await stored()).toEqual(before);
    expect(await episodesOf(organization.id, invitee.userId)).toEqual(episodes);
  });

  it('refuses a body outside the contract with field paths and changes nothing', async () => {
    const { invitee, invitation, token } = await invited();
    const post = (body: object) => as(invitee.token).post('/invitations/accept').send(body);

    expectFields(await post({}), ['body.token']);
    expectFields(await post({ token: token.slice(1) }), ['body.token']);
    expectFields(await post({ token: `${token}=` }), ['body.token']);
    expectFields(await post({ token: ` ${token}` }), ['body.token']);
    expectFields(await post({ token, organizationId: uuidv7() }), ['body.organizationId']);

    expect(await stateOf(invitation.id)).toEqual(PENDING);
  });

  it('answers another verified address with 403 INVITATION_EMAIL_MISMATCH and leaves the invitation usable', async () => {
    const { organization, invitee, invitation, token } = await invited();
    const other = await verifiedAccount();
    const mark = logMark();

    expectError(await accept(other.token, token), 'INVITATION_EMAIL_MISMATCH', 403);

    expect(await stateOf(invitation.id)).toEqual(PENDING);
    expect(await episodesOf(organization.id, other.userId)).toEqual([]);
    expect(logged('invitation.accept', mark)).toMatchObject([
      { level: WARN, outcome: 'INVITATION_EMAIL_MISMATCH', invitationId: invitation.id },
    ]);
    expectAcceptance(await accept(invitee.token, token));
  });

  it('answers 401 without a session and 403 to the invited address while it is unverified', async () => {
    const { owner, organization } = await ownedOrganization();
    const unverified = await account();
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, unverified.email),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);

    expectError(await api().post('/invitations/accept').send({ token }), 'UNAUTHENTICATED', 401);
    expectError(await accept(unverified.token, token), 'EMAIL_NOT_VERIFIED', 403);

    expect(await stateOf(invitation.id)).toEqual(PENDING);
    expect(await episodesOf(organization.id, unverified.userId)).toEqual([]);
  });

  it('promotes an active MEMBER in place: same episode, one PROMOTED_TO_OWNER event, workspace episodes untouched', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    for (const [role, reviewerEligible] of [
      ['MEMBER', true],
      ['OWNER', false],
    ] as const) {
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId: await insertWorkspace(fixtureClient(), { organizationId: organization.id }),
        organizationId: organization.id,
        organizationMembershipId: member.episodeId ?? '',
        userId: member.userId,
        role,
        reviewerEligible,
      });
    }
    const workspaceEpisodes = () =>
      testDb().prisma.$queryRaw`
        SELECT * FROM workspace_memberships WHERE user_id = ${member.userId}::uuid ORDER BY id`;
    const workspaceBefore = await workspaceEpisodes();
    expect(workspaceBefore).toHaveLength(2);
    const [before] = await episodesOf(organization.id, member.userId);
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, member.email, 'OWNER'),
      201,
    );

    expect(
      expectAcceptance(await accept(member.token, await tokenOfInvitation(invitation.id))),
    ).toEqual({
      organizationId: organization.id,
      workspaceId: null,
      role: 'OWNER',
      outcome: 'PROMOTED',
    });

    expect(await episodesOf(organization.id, member.userId)).toEqual([
      { ...before, role: 'OWNER' },
    ]);
    expect(await eventsOf(before?.id ?? '')).toEqual([
      { eventType: 'PROMOTED_TO_OWNER', actorUserId: member.userId, invitationId: invitation.id },
    ]);
    expect(await workspaceEpisodes()).toEqual(workspaceBefore);
    expect(await stateOf(invitation.id)).toMatchObject({
      status: 'ACCEPTED',
      acceptedByUserId: member.userId,
    });
  });

  it('answers a DEACTIVATED episode with 409 MEMBERSHIP_DEACTIVATED, then accepts after a reactivation', async () => {
    const { owner, organization } = await ownedOrganization();
    const invitee = await verifiedAccount();
    const episodeId = await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: invitee.userId,
      role: 'MEMBER',
      status: 'DEACTIVATED',
      deactivatedAt: new Date(),
    });
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, invitee.email, 'OWNER'),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);

    expectError(await accept(invitee.token, token), 'MEMBERSHIP_DEACTIVATED', 409);
    expect(await stateOf(invitation.id)).toEqual(PENDING);
    expect(await eventsOf(episodeId)).toEqual([]);

    await fixtureClient().query(
      "UPDATE organization_memberships SET status = 'ACTIVE', deactivated_at = NULL WHERE id = $1",
      [episodeId],
    );
    expect(expectAcceptance(await accept(invitee.token, token)).outcome).toBe('PROMOTED');
  });

  it('answers a DEACTIVATED OWNER episode with 409 MEMBERSHIP_DEACTIVATED, not ALREADY_HAS_ROLE', async () => {
    const { organization, invitee, invitation, token } = await invited('MEMBER');
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: invitee.userId,
      role: 'OWNER',
      status: 'DEACTIVATED',
      deactivatedAt: new Date(),
    });

    expectError(await accept(invitee.token, token), 'MEMBERSHIP_DEACTIVATED', 409);
    expect(await stateOf(invitation.id)).toEqual(PENDING);
  });

  it.each([
    ['OWNER', 'MEMBER'],
    ['OWNER', 'OWNER'],
    ['MEMBER', 'MEMBER'],
  ])(
    'answers an active %s episode with a %s invitation with 409 ALREADY_HAS_ROLE and keeps it PENDING',
    async (held, invitedRole) => {
      // Issued first: issue itself refuses a recipient who already holds the role.
      const { organization, invitee, invitation, token } = await invited(invitedRole);
      const episodeId = await insertOrganizationMembership(fixtureClient(), {
        organizationId: organization.id,
        userId: invitee.userId,
        role: held as 'OWNER' | 'MEMBER',
        status: 'ACTIVE',
      });
      const before = await episodesOf(organization.id, invitee.userId);

      expectError(await accept(invitee.token, token), 'ALREADY_HAS_ROLE', 409);

      expect(await stateOf(invitation.id)).toEqual(PENDING);
      expect(await episodesOf(organization.id, invitee.userId)).toEqual(before);
      expect(await eventsOf(episodeId)).toEqual([]);
    },
  );

  it.each(['deactivated', 'ended', 'member'])(
    'marks the invitation INVALIDATED and answers 400 when its inviter is %s, while another owner stays active',
    async (state) => {
      const { owner, organization, invitee, invitation, token } = await invited();
      await actorIn(organization.id, 'owner');
      // A role never goes down (a database trigger), so the inviter who is a MEMBER now left
      // as an owner and came back as a member: a new episode.
      const change = {
        deactivated: "status = 'DEACTIVATED', deactivated_at = now()",
        ended: "status = 'ENDED', end_reason = 'REMOVED', ended_at = now()",
        member: "status = 'ENDED', end_reason = 'LEFT', ended_at = now()",
      }[state];
      await fixtureClient().query(
        `UPDATE organization_memberships SET ${change ?? ''} WHERE id = $1`,
        [organization.membership.id],
      );
      if (state === 'member') {
        await insertOrganizationMembership(fixtureClient(), {
          organizationId: organization.id,
          userId: owner.userId,
          role: 'MEMBER',
          status: 'ACTIVE',
        });
      }
      const mark = logMark();

      expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);

      // The mark committed although the answer is an error (FR-02: the invitation becomes invalid).
      expect(await stateOf(invitation.id)).toEqual({
        status: 'INVALIDATED',
        acceptedByUserId: null,
        accepted: false,
        closed: true,
      });
      expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
      expect(logged('invitation.accept', mark)).toMatchObject([
        { level: WARN, outcome: 'INVALIDATED', invitationId: invitation.id },
      ]);
      expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);
    },
  );

  it('gives a user removed earlier a new episode and leaves the ended one as it was', async () => {
    const { owner, organization } = await ownedOrganization();
    const removed = await actorIn(organization.id, 'ended');
    const [ended] = await episodesOf(organization.id, removed.userId);
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, removed.email),
      201,
    );

    expect(
      expectAcceptance(await accept(removed.token, await tokenOfInvitation(invitation.id))).outcome,
    ).toBe('JOINED');

    const episodes = await episodesOf(organization.id, removed.userId);
    expect(episodes).toEqual([
      ended,
      expect.objectContaining({
        role: 'MEMBER',
        status: 'ACTIVE',
        acceptedInvitationId: invitation.id,
      }),
    ]);
    expect(episodes[1]?.id).not.toBe(ended?.id);
  });

  it('answers the token of a workspace invitation with 400 until workspace acceptance exists', async () => {
    const { owner, organization } = await ownedOrganization();
    const invitee = await verifiedAccount();
    const invitationId = await insertInvitation(fixtureClient(), {
      organizationId: organization.id,
      workspaceId: await insertWorkspace(fixtureClient(), { organizationId: organization.id }),
      email: invitee.email,
      role: 'OWNER',
      inviterUserId: owner.userId,
    });
    const token = await giveDerivedToken(invitationId);

    expectError(await accept(invitee.token, token), 'TOKEN_INVALID', 400);

    expect(await stateOf(invitationId)).toEqual(PENDING);
    expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
  });

  it('takes the organization row, then the invitation row', async () => {
    const { organization, invitee, invitation, token } = await invited();
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === 'invitation.accept') locks.push(event);
      },
    });

    expectAcceptance(await accept(invitee.token, token));

    expect(locks.map(({ level, table, ids, mode }) => ({ level, table, ids, mode }))).toEqual([
      { level: 'organization', table: 'organizations', ids: [organization.id], mode: 'UPDATE' },
      { level: 'entity', table: 'invitations', ids: [invitation.id], mode: 'UPDATE' },
    ]);
  });
});

describe('acceptance under concurrency', () => {
  it('acceptance first, cancel second: the cancel waits on the organization row, then answers 404', async () => {
    const { owner, organization, invitee, invitation, token } = await invited();
    const barrier = useBarrier();
    const accepting = barrier.checkpoint('acceptance holds its locks', 'beforeCommit', {
      label: 'invitation.accept',
    });

    const first = accept(invitee.token, token).then((response) => response);
    await accepting.reached;
    const second = cancel(owner.token, organization.id, invitation.id).then((response) => response);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
    expect(await waitsOnOrganizationRow(waiter)).toBe(true);
    accepting.release();

    expectAcceptance(await first);
    expectError(await second, 'NOT_FOUND', 404);
    expect(await stateOf(invitation.id)).toMatchObject({ status: 'ACCEPTED', closed: false });
    expect(await episodesOf(organization.id, invitee.userId)).toHaveLength(1);
  });

  it('cancel first, acceptance second: the acceptance waits on the organization row, then answers 400', async () => {
    const { owner, organization, invitee, invitation, token } = await invited();
    const barrier = useBarrier();
    const cancelling = barrier.checkpoint('cancel holds its locks', 'beforeCommit', {
      label: 'invitation.cancel',
    });

    const first = cancel(owner.token, organization.id, invitation.id).then((response) => response);
    await cancelling.reached;
    const second = accept(invitee.token, token).then((response) => response);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
    expect(await waitsOnOrganizationRow(waiter)).toBe(true);
    cancelling.release();

    expectInvitation(await first, 200);
    expectError(await second, 'TOKEN_INVALID', 400);
    expect(await stateOf(invitation.id)).toMatchObject({ status: 'CANCELLED', accepted: false });
    expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
  });

  it('two acceptances of one token: one 200, one 400, one episode, one event', async () => {
    const { organization, invitee, token } = await invited();
    const barrier = useBarrier();
    const accepting = barrier.checkpoint('first acceptance holds its locks', 'beforeCommit', {
      label: 'invitation.accept',
      attempt: 1,
    });

    const first = accept(invitee.token, token).then((response) => response);
    await accepting.reached;
    const second = accept(invitee.token, token).then((response) => response);
    const waiter = await lockWaiterPid();
    await waitUntilBlocked(testDb().prisma, waiter);
    expect(await waitsOnOrganizationRow(waiter)).toBe(true);
    accepting.release();

    expectAcceptance(await first);
    expectError(await second, 'TOKEN_INVALID', 400);
    const episodes = await episodesOf(organization.id, invitee.userId);
    expect(episodes).toHaveLength(1);
    expect(await eventsOf(episodes[0]?.id ?? '')).toHaveLength(1);
  });

  it('reads the state again under the lock: a cancel committed after the unlocked read makes it 400', async () => {
    const { owner, organization, invitee, invitation, token } = await invited();
    const barrier = useBarrier();
    const beforeLock = barrier.checkpoint('acceptance found the invitation', 'beforeLock', {
      label: 'invitation.accept',
      level: 'organization',
    });

    const pending = accept(invitee.token, token).then((response) => response);
    await beforeLock.reached;
    expectInvitation(await cancel(owner.token, organization.id, invitation.id), 200);
    beforeLock.release();

    expectError(await pending, 'TOKEN_INVALID', 400);
    expect(await stateOf(invitation.id)).toMatchObject({ status: 'CANCELLED', accepted: false });
    expect(await episodesOf(organization.id, invitee.userId)).toEqual([]);
  });
});

describe('GET /me/invitations', () => {
  it("lists the pending, unexpired organization invitations of the caller's address only, with the organization's name", async () => {
    const invitee = await verifiedAccount();
    const other = await verifiedAccount();
    const expected: unknown[] = [];
    for (const role of ['MEMBER', 'OWNER']) {
      const { owner, organization } = await ownedOrganization();
      const invitation = expectInvitation(
        await issue(owner.token, organization.id, invitee.email, role),
        201,
      );
      expectInvitation(await issue(owner.token, organization.id, other.email, role), 201);
      expected.push({
        id: invitation.id,
        organization: { id: organization.id, name: organization.name },
        role,
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
      });
    }
    // Stored in another letter case: the address column is case-insensitive.
    const { owner, organization } = await ownedOrganization();
    const upper = await insertInvitation(fixtureClient(), {
      organizationId: organization.id,
      email: invitee.email.toUpperCase(),
      inviterUserId: owner.userId,
    });
    const [upperRow] = await testDb().prisma.$queryRaw<{ expiresAt: Date; createdAt: Date }[]>`
      SELECT expires_at AS "expiresAt", created_at AS "createdAt" FROM invitations
       WHERE id = ${upper}::uuid`;
    expected.push({
      id: upper,
      organization: { id: organization.id, name: organization.name },
      role: 'MEMBER',
      expiresAt: upperRow?.expiresAt.toISOString(),
      createdAt: upperRow?.createdAt.toISOString(),
    });
    // Left out: cancelled, expired and workspace invitations to the same address.
    {
      const dead = await ownedOrganization();
      const cancelled = expectInvitation(
        await issue(dead.owner.token, dead.organization.id, invitee.email),
        201,
      );
      expectInvitation(await cancel(dead.owner.token, dead.organization.id, cancelled.id), 200);
      const expired = expectInvitation(
        await issue(dead.owner.token, dead.organization.id, invitee.email, 'OWNER'),
        201,
      );
      await fixtureClient().query(
        "UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1",
        [expired.id],
      );
      await insertInvitation(fixtureClient(), {
        organizationId: dead.organization.id,
        workspaceId: await insertWorkspace(fixtureClient(), {
          organizationId: dead.organization.id,
        }),
        email: invitee.email,
        inviterUserId: dead.owner.userId,
      });
    }

    const page = pageOfMine.parse((await as(invitee.token).get('/me/invitations')).body);
    expect(page.data).toEqual(expected);
    expect(page.meta).toEqual({ nextCursor: null, hasMore: false, limit: 50 });

    const first = pageOfMine.parse((await as(invitee.token).get('/me/invitations?limit=2')).body);
    expect(first.data).toEqual(expected.slice(0, 2));
    expect(first.meta).toMatchObject({ hasMore: true, limit: 2 });
    const second = pageOfMine.parse(
      (await as(invitee.token).get(`/me/invitations?limit=2&cursor=${first.meta.nextCursor ?? ''}`))
        .body,
    );
    expect(second.data).toEqual(expected.slice(2));
    expect(second.meta).toEqual({ nextCursor: null, hasMore: false, limit: 2 });

    const others = pageOfMine.parse((await as(other.token).get('/me/invitations')).body);
    expect(others.data.map(({ id }) => id)).not.toContain(upper);
    expect(others.data).toHaveLength(2);
  });

  it('lists an accepted invitation no more, and accepts its row as a cursor', async () => {
    const { invitee, invitation, token } = await invited();
    const listed = pageOfMine.parse((await as(invitee.token).get('/me/invitations')).body);
    expect(listed.data.map(({ id }) => id)).toEqual([invitation.id]);

    expectAcceptance(await accept(invitee.token, token));

    const after = pageOfMine.parse((await as(invitee.token).get('/me/invitations')).body);
    expect(after.data).toEqual([]);
    const fromCursor = await as(invitee.token).get(`/me/invitations?cursor=${invitation.id}`);
    expect(pageOfMine.parse(fromCursor.body).data).toEqual([]);
  });

  it("refuses another address's invitation as a cursor and a limit over 100", async () => {
    const { invitation } = await invited();
    const caller = await verifiedAccount();

    expectFields(await as(caller.token).get(`/me/invitations?cursor=${invitation.id}`), [
      'query.cursor',
    ]);
    expectFields(await as(caller.token).get('/me/invitations?limit=101'), ['query.limit']);
  });

  it('answers 401 without a session and 403 to an unverified account', async () => {
    expectError(await api().get('/me/invitations'), 'UNAUTHENTICATED', 401);
    const unverified = await account(fakeEmail());
    expectError(await as(unverified.token).get('/me/invitations'), 'EMAIL_NOT_VERIFIED', 403);
  });
});

describe('the invitations.accept limit', () => {
  it('allows 20 acceptances per account in 10 minutes, then answers 429 and commits nothing', async () => {
    const { invitee, invitation, token } = await invited();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expectError(await accept(invitee.token, UNKNOWN_TOKEN), 'TOKEN_INVALID', 400);
    }

    expectLimited(await accept(invitee.token, token), 600);

    expect(await stateOf(invitation.id)).toEqual(PENDING);
  });
});

it('never logs an email address, an organization name, a token or a cookie', () => {
  expectNoSecretLogged();
});
