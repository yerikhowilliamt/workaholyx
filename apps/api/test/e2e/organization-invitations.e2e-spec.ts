// The organization invitation routes through HTTP on real PostgreSQL: issue with the duplicate and
// expiry rules (D-19, ERD §5.2), the recipient check, cancel and resend (FR-02, AC-32), the answer
// to every caller state, the tenant boundary, the list, the locks of System Design §4.8.3 with two
// writers forced to queue, the rate limit and the log events. The email itself is proven in
// send-email.int-spec.ts.
import { invitationSchema, paginatedEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertInvitation,
  insertOrganizationMembership,
  insertWorkspace,
} from '../support/fixtures';
import {
  ACTOR_STATES,
  type ActorState,
  account,
  actorIn,
  api,
  as,
  expectError,
  expectFields,
  expectInvitation,
  expectLimited,
  expectNoSecretLogged,
  fakeEmail,
  fixtureClient,
  idleInTransactionPid,
  INFO,
  invitationJobsOf,
  invitationsOf,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  uniqueName,
  useBarrier,
  useTransactionHooks,
  verifiedAccount,
  WARN,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const SEVEN_DAYS = 7 * 24 * 3600;
const pageOfInvitations = paginatedEnvelopeSchema(invitationSchema);

const invitationsPath = (organizationId: string): string =>
  `/organizations/${organizationId}/invitations`;

function issue(token: string, organizationId: string, email: string, role = 'MEMBER') {
  return as(token).post(invitationsPath(organizationId)).send({ email, role });
}

const cancel = (token: string, organizationId: string, invitationId: string) =>
  as(token).post(`${invitationsPath(organizationId)}/${invitationId}/cancel`);

const resend = (token: string, organizationId: string, invitationId: string) =>
  as(token).post(`${invitationsPath(organizationId)}/${invitationId}/resend`);

/** An organization, its owner and one pending invitation issued through the API. */
async function invited(role = 'MEMBER') {
  const { owner, organization } = await ownedOrganization();
  const email = fakeEmail();
  const invitation = expectInvitation(await issue(owner.token, organization.id, email, role), 201);
  return { owner, organization, email, invitation };
}

async function expireInvitation(invitationId: string): Promise<void> {
  await fixtureClient().query(
    "UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1",
    [invitationId],
  );
}

/** Every field of an invitation log line: IDs and an outcome, nothing a user typed. */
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

describe('POST /organizations/:organizationId/invitations', () => {
  it("commits one pending row whose verifier is the derived token's and one email job of its ID", async () => {
    const { owner, organization } = await ownedOrganization();
    const email = fakeEmail();
    const mark = logMark();

    const invitation = expectInvitation(
      await issue(owner.token, organization.id, `  ${email.toUpperCase()} `),
      201,
    );

    expect(invitation).toMatchObject({
      email,
      role: 'MEMBER',
      status: 'PENDING',
      inviterUserId: owner.userId,
    });
    const rows = await invitationsOf(organization.id);
    expect(rows).toEqual([
      expect.objectContaining({
        id: invitation.id,
        email,
        role: 'MEMBER',
        status: 'PENDING',
        workspaceId: null,
        inviterUserId: owner.userId,
        replacesInvitationId: null,
        verifierMatches: true,
        lifetimeSeconds: SEVEN_DAYS,
        closed: false,
      }),
    ]);
    expect(rows[0]?.expiresAt.toISOString()).toBe(invitation.expiresAt);
    expect(await invitationJobsOf(organization.id)).toEqual([
      {
        payload: { invitationId: invitation.id },
        idempotencyKey: `send-email:invitation:${invitation.id}`,
        maxAttempts: 8,
      },
    ]);

    const lines = logged('invitation.create', mark);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
    expect(lines[0]).toMatchObject({
      level: INFO,
      outcome: 'OK',
      userId: owner.userId,
      organizationId: organization.id,
      invitationId: invitation.id,
    });
  });

  it('answers a repeat for the same address in another letter case with the same invitation: 200, no row, no job, same expiry', async () => {
    const { owner, organization, email, invitation } = await invited();
    const before = await invitationsOf(organization.id);
    const mark = logMark();

    const repeat = expectInvitation(
      await issue(owner.token, organization.id, email.toUpperCase()),
      200,
    );

    expect(repeat).toEqual(invitation);
    expect(await invitationsOf(organization.id)).toEqual(before);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
    expect(logged('invitation.create', mark)).toMatchObject([
      { level: INFO, outcome: 'EXISTING', invitationId: invitation.id },
    ]);
  });

  it('creates a second invitation for the same address with another role', async () => {
    const { owner, organization, email, invitation } = await invited('MEMBER');

    const owned = expectInvitation(await issue(owner.token, organization.id, email, 'OWNER'), 201);

    expect(owned.id).not.toBe(invitation.id);
    expect(
      (await invitationsOf(organization.id)).map(({ role, status }) => [role, status]),
    ).toEqual([
      ['MEMBER', 'PENDING'],
      ['OWNER', 'PENDING'],
    ]);
    expect(await invitationJobsOf(organization.id)).toHaveLength(2);
  });

  it('marks a pending invitation past its expiry EXPIRED and creates a new one', async () => {
    const { owner, organization, email, invitation } = await invited();
    await expireInvitation(invitation.id);

    const renewed = expectInvitation(await issue(owner.token, organization.id, email), 201);

    expect(renewed.id).not.toBe(invitation.id);
    expect(await invitationsOf(organization.id)).toEqual([
      expect.objectContaining({ id: invitation.id, status: 'EXPIRED', closed: true }),
      expect.objectContaining({
        id: renewed.id,
        status: 'PENDING',
        closed: false,
        replacesInvitationId: null,
        lifetimeSeconds: SEVEN_DAYS,
      }),
    ]);
    expect(await invitationJobsOf(organization.id)).toHaveLength(2);
  });

  it.each<[ActorState, string]>([
    ['member', 'MEMBER'],
    ['owner', 'MEMBER'],
    ['owner', 'OWNER'],
  ])(
    'answers 409 ALREADY_HAS_ROLE for an active %s invited as %s and commits nothing',
    async (state, role) => {
      const { owner, organization } = await ownedOrganization();
      const holder = await actorIn(organization.id, state);
      const mark = logMark();

      expectError(
        await issue(owner.token, organization.id, holder.email.toUpperCase(), role),
        'ALREADY_HAS_ROLE',
        409,
      );

      expect(await invitationsOf(organization.id)).toEqual([]);
      expect(await invitationJobsOf(organization.id)).toEqual([]);
      expect(logged('invitation.create', mark)).toMatchObject([
        { level: WARN, outcome: 'ALREADY_HAS_ROLE', organizationId: organization.id },
      ]);
    },
  );

  it.each<[ActorState, string]>([
    ['member', 'OWNER'],
    ['deactivated', 'MEMBER'],
    ['deactivated', 'OWNER'],
    ['ended', 'MEMBER'],
  ])('invites a user whose episode is %s as %s', async (state, role) => {
    const { owner, organization } = await ownedOrganization();
    const holder = await actorIn(organization.id, state);

    const invitation = expectInvitation(
      await issue(owner.token, organization.id, holder.email, role),
      201,
    );

    expect(invitation).toMatchObject({ email: holder.email, role, status: 'PENDING' });
  });

  it('does not count a holder of the role in another organization', async () => {
    const { owner, organization } = await ownedOrganization();
    const other = await ownedOrganization();

    expectInvitation(await issue(owner.token, organization.id, other.owner.email, 'OWNER'), 201);
  });

  it('two concurrent issues for one address and role: the second waits on the organization row, then answers 200 with the same invitation', async () => {
    const { owner, organization } = await ownedOrganization();
    const email = fakeEmail();
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first holds the organization row', 'afterLock', {
      label: 'invitation.create',
      level: 'organization',
    });

    // supertest sends a request only once it is awaited or then'd.
    const first = issue(owner.token, organization.id, email).then((response) => response);
    await firstHolds.reached;
    const second = issue(owner.token, organization.id, email).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
    firstHolds.release();

    const created = expectInvitation(await first, 201);
    const repeated = expectInvitation(await second, 200);
    expect(repeated).toEqual(created);
    expect(await invitationsOf(organization.id)).toEqual([
      expect.objectContaining({ id: created.id, status: 'PENDING' }),
    ]);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
  });

  it('refuses an invalid body with field paths and commits nothing', async () => {
    const { owner, organization } = await ownedOrganization();
    const path = invitationsPath(organization.id);
    const post = (body: object): Promise<Response> => as(owner.token).post(path).send(body);

    expectFields(await post({ email: 'not-an-address', role: 'MEMBER' }), ['body.email']);
    expectFields(await post({ email: fakeEmail(), role: 'ADMIN' }), ['body.role']);
    expectFields(await post({}), ['body.email', 'body.role']);
    expectFields(await post({ email: fakeEmail(), role: 'MEMBER', workspaceId: uuidv7() }), [
      'body.workspaceId',
    ]);
    expectFields(await issue(owner.token, 'not-an-id', fakeEmail()), ['params.organizationId']);
    expect(await invitationsOf(organization.id)).toEqual([]);
  });
});

describe('POST /organizations/:organizationId/invitations/:invitationId/cancel', () => {
  it('cancels a pending invitation once, then answers 404', async () => {
    const { owner, organization, invitation } = await invited();
    const mark = logMark();

    const cancelled = expectInvitation(
      await cancel(owner.token, organization.id, invitation.id),
      200,
    );

    expect(cancelled).toEqual({ ...invitation, status: 'CANCELLED' });
    expect(await invitationsOf(organization.id)).toEqual([
      expect.objectContaining({ id: invitation.id, status: 'CANCELLED', closed: true }),
    ]);
    expectError(await cancel(owner.token, organization.id, invitation.id), 'NOT_FOUND', 404);
    expectError(await resend(owner.token, organization.id, invitation.id), 'NOT_FOUND', 404);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
    expect(logged('invitation.cancel', mark)).toMatchObject([
      { level: INFO, outcome: 'OK', userId: owner.userId, invitationId: invitation.id },
      { level: WARN, outcome: 'NOT_FOUND', invitationId: invitation.id },
    ]);
  });
});

describe('POST /organizations/:organizationId/invitations/:invitationId/resend', () => {
  it('replaces the invitation: a new row naming the old one, issued by the resending owner, and the old one SUPERSEDED', async () => {
    const { organization, email, invitation } = await invited('OWNER');
    const second = await actorIn(organization.id, 'owner');
    const mark = logMark();

    const replacement = expectInvitation(
      await resend(second.token, organization.id, invitation.id),
      201,
    );

    expect(replacement).toMatchObject({
      email,
      role: 'OWNER',
      status: 'PENDING',
      inviterUserId: second.userId,
    });
    expect(replacement.id).not.toBe(invitation.id);
    const [old, created] = await invitationsOf(organization.id);
    expect(old).toMatchObject({ id: invitation.id, status: 'SUPERSEDED', closed: true });
    expect(created).toMatchObject({
      id: replacement.id,
      status: 'PENDING',
      replacesInvitationId: invitation.id,
      inviterUserId: second.userId,
      verifierMatches: true,
      lifetimeSeconds: SEVEN_DAYS,
      closed: false,
    });
    expect(created?.expiresAt.getTime()).toBeGreaterThan(old?.expiresAt.getTime() ?? Infinity);
    expect((await invitationJobsOf(organization.id)).map((job) => job.payload)).toEqual([
      { invitationId: invitation.id },
      { invitationId: replacement.id },
    ]);
    expect(logged('invitation.resend', mark)).toMatchObject([
      {
        level: INFO,
        outcome: 'OK',
        userId: second.userId,
        invitationId: invitation.id,
        replacementId: replacement.id,
      },
    ]);

    expectError(await resend(second.token, organization.id, invitation.id), 'NOT_FOUND', 404);
    expectError(await cancel(second.token, organization.id, invitation.id), 'NOT_FOUND', 404);
    expect(await invitationsOf(organization.id)).toHaveLength(2);
  });

  it('answers 409 ALREADY_HAS_ROLE when the recipient holds the role by now, and changes nothing', async () => {
    const { owner, organization } = await ownedOrganization();
    const recipient = await verifiedAccount();
    const invitation = expectInvitation(
      await issue(owner.token, organization.id, recipient.email),
      201,
    );
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: recipient.userId,
      role: 'MEMBER',
    });
    const before = await invitationsOf(organization.id);

    expectError(await resend(owner.token, organization.id, invitation.id), 'ALREADY_HAS_ROLE', 409);

    expect(await invitationsOf(organization.id)).toEqual(before);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
  });
});

describe('cancel and resend', () => {
  it.each([
    ['cancel', cancel],
    ['resend', resend],
  ])(
    '%s of a pending invitation past its expiry answers 404 and leaves the row',
    async (_name, command) => {
      const { owner, organization, invitation } = await invited();
      await expireInvitation(invitation.id);
      const before = await invitationsOf(organization.id);

      expectError(await command(owner.token, organization.id, invitation.id), 'NOT_FOUND', 404);

      expect(await invitationsOf(organization.id)).toEqual(before);
    },
  );

  it.each([
    ['cancel', cancel],
    ['resend', resend],
  ])(
    '%s answers 404 for an invitation of another organization, a workspace invitation and an unknown ID',
    async (_name, command) => {
      const { owner, organization } = await ownedOrganization();
      const other = await invited();
      const workspaceId = await insertWorkspace(fixtureClient(), {
        organizationId: organization.id,
      });
      const workspaceInvitation = await insertInvitation(fixtureClient(), {
        organizationId: organization.id,
        workspaceId,
        inviterUserId: owner.userId,
      });

      for (const id of [other.invitation.id, workspaceInvitation, uuidv7()]) {
        expectError(await command(owner.token, organization.id, id), 'NOT_FOUND', 404);
      }
      expect(await invitationsOf(other.organization.id)).toEqual([
        expect.objectContaining({ id: other.invitation.id, status: 'PENDING' }),
      ]);
      expect(await invitationsOf(organization.id)).toEqual([
        expect.objectContaining({ id: workspaceInvitation, status: 'PENDING' }),
      ]);
    },
  );

  it('takes the organization row, then the invitation row', async () => {
    const { owner, organization, email, invitation } = await invited();
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label.startsWith('invitation.')) locks.push(event);
      },
    });
    const organizationLock = {
      level: 'organization',
      table: 'organizations',
      ids: [organization.id],
      mode: 'UPDATE',
    };
    const invitationLock = (id: string) => ({
      level: 'entity',
      table: 'invitations',
      ids: [id],
      mode: 'UPDATE',
    });

    expectInvitation(await issue(owner.token, organization.id, fakeEmail()), 201);
    expectInvitation(await issue(owner.token, organization.id, email), 200);
    const replacement = expectInvitation(
      await resend(owner.token, organization.id, invitation.id),
      201,
    );
    expectInvitation(await cancel(owner.token, organization.id, replacement.id), 200);

    expect(
      locks.map(({ label, level, table, ids, mode }) => [label, { level, table, ids, mode }]),
    ).toEqual([
      ['invitation.create', organizationLock],
      ['invitation.create', organizationLock],
      ['invitation.create', invitationLock(invitation.id)],
      ['invitation.resend', organizationLock],
      ['invitation.resend', invitationLock(invitation.id)],
      ['invitation.cancel', organizationLock],
      ['invitation.cancel', invitationLock(replacement.id)],
    ]);
  });

  it.each<['cancel' | 'resend', 'cancel' | 'resend']>([
    ['cancel', 'resend'],
    ['resend', 'cancel'],
  ])(
    "%s raced with %s: the second waits, then answers 404, and the first one's state is committed",
    async (firstName, secondName) => {
      const { owner, organization, invitation } = await invited();
      const commands = { cancel, resend };
      const barrier = useBarrier();
      const firstHolds = barrier.checkpoint('first holds the organization row', 'afterLock', {
        label: `invitation.${firstName}`,
        level: 'organization',
      });

      const first = commands[firstName](owner.token, organization.id, invitation.id).then(
        (response) => response,
      );
      await firstHolds.reached;
      const second = commands[secondName](owner.token, organization.id, invitation.id).then(
        (response) => response,
      );
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([await idleInTransactionPid()]);
      firstHolds.release();

      const won = expectInvitation(await first, firstName === 'cancel' ? 200 : 201);
      expectError(await second, 'NOT_FOUND', 404);
      const rows = await invitationsOf(organization.id);
      if (firstName === 'cancel') {
        expect(rows).toEqual([expect.objectContaining({ id: invitation.id, status: 'CANCELLED' })]);
        expect(await invitationJobsOf(organization.id)).toHaveLength(1);
      } else {
        expect(rows).toEqual([
          expect.objectContaining({ id: invitation.id, status: 'SUPERSEDED' }),
          expect.objectContaining({ id: won.id, status: 'PENDING' }),
        ]);
        expect(await invitationJobsOf(organization.id)).toHaveLength(2);
      }
    },
  );
});

describe('GET /organizations/:organizationId/invitations', () => {
  it('pages the pending, unexpired invitations of this organization only, its workspace invitations included, oldest first', async () => {
    const { owner, organization } = await ownedOrganization();
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push(expectInvitation(await issue(owner.token, organization.id, fakeEmail()), 201).id);
    }
    const [kept1, cancelled, kept2, expired, kept3] = ids as [
      string,
      string,
      string,
      string,
      string,
    ];
    expectInvitation(await cancel(owner.token, organization.id, cancelled), 200);
    await expireInvitation(expired);
    const workspaceId = await insertWorkspace(fixtureClient(), {
      organizationId: organization.id,
      name: 'Listed Workspace',
    });
    const scoped = await insertInvitation(fixtureClient(), {
      organizationId: organization.id,
      workspaceId,
      inviterUserId: owner.userId,
    });
    const other = await invited();
    const path = invitationsPath(organization.id);

    const first = pageOfInvitations.parse(
      (await as(owner.token).get(path).query({ limit: '2' })).body,
    );
    expect(first).toMatchObject({ status: 200, code: 'OK', errors: null });
    expect(first.data.map((item) => item.id)).toEqual([kept1, kept2]);
    expect(first.data.map((item) => item.workspace)).toEqual([null, null]);
    expect(first.meta).toEqual({ nextCursor: kept2, hasMore: true, limit: 2 });
    const second = pageOfInvitations.parse(
      (await as(owner.token).get(path).query({ limit: '2', cursor: kept2 })).body,
    );
    expect(second.data.map((item) => [item.id, item.workspace])).toEqual([
      [kept3, null],
      [scoped, { id: workspaceId, name: 'Listed Workspace' }],
    ]);
    expect(second.meta).toEqual({ nextCursor: null, hasMore: false, limit: 2 });

    // A row of this list's scope that has left the list is still a cursor; another's is not.
    const afterCancelled = pageOfInvitations.parse(
      (await as(owner.token).get(path).query({ cursor: cancelled })).body,
    );
    expect(afterCancelled.data.map((item) => item.id)).toEqual([kept2, kept3, scoped]);
    expectFields(await as(owner.token).get(path).query({ cursor: other.invitation.id }), [
      'query.cursor',
    ]);
    expectFields(await as(owner.token).get(path).query({ limit: '101' }), ['query.limit']);
  });
});

/** Every route of this file, by the caller's token, the organization and an invitation. */
type Route = (token: string, organizationId: string, invitationId: string) => Promise<Response>;

const ROUTES: Record<'issue' | 'list' | 'cancel' | 'resend', Route> = {
  issue: (token, organizationId) => issue(token, organizationId, fakeEmail()),
  list: (token, organizationId) => as(token).get(invitationsPath(organizationId)),
  cancel,
  resend,
};

const ALLOWED: Record<keyof typeof ROUTES, number> = {
  issue: 201,
  list: 200,
  cancel: 200,
  resend: 201,
};

const REFUSED: Record<Exclude<ActorState, 'owner'>, ['NOT_FOUND' | 'FORBIDDEN', number]> = {
  none: ['NOT_FOUND', 404],
  ended: ['NOT_FOUND', 404],
  deactivated: ['FORBIDDEN', 403],
  member: ['FORBIDDEN', 403],
};

describe('who may issue, list, cancel and resend', () => {
  const cells = Object.keys(ROUTES).flatMap((route) =>
    ACTOR_STATES.map((state) => [route as keyof typeof ROUTES, state] as const),
  );

  it.each(cells)('%s by a caller in state %s', async (route, state) => {
    const { organization, invitation } = await invited();
    const caller = await actorIn(organization.id, state);
    const before = await invitationsOf(organization.id);

    const response = await ROUTES[route](caller.token, organization.id, invitation.id);

    if (state === 'owner') {
      expect(response.status).toBe(ALLOWED[route]);
      return;
    }
    const [code, status] = REFUSED[state];
    expectError(response, code, status);
    expect(await invitationsOf(organization.id)).toEqual(before);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
  });

  it.each(Object.keys(ROUTES))(
    '%s answers 401 without a session and 403 to an unverified account',
    async (route) => {
      const { organization, invitation } = await invited();
      const path =
        route === 'issue' || route === 'list'
          ? invitationsPath(organization.id)
          : `${invitationsPath(organization.id)}/${invitation.id}/${route}`;
      const anonymous = route === 'list' ? api().get(path) : api().post(path).send({});
      expectError(await anonymous, 'UNAUTHENTICATED', 401);

      const unverified = await account();
      expectError(
        await ROUTES[route as keyof typeof ROUTES](
          unverified.token,
          organization.id,
          invitation.id,
        ),
        'EMAIL_NOT_VERIFIED',
        403,
      );
    },
  );
});

describe('rate limits', () => {
  it('allows 30 invitation emails per account in an hour, issue and resend together, then answers 429', async () => {
    const { owner, organization } = await ownedOrganization();
    const ids: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      ids.push(expectInvitation(await issue(owner.token, organization.id, fakeEmail()), 201).id);
    }
    for (const id of ids.slice(0, 10)) {
      expect((await resend(owner.token, organization.id, id)).status).toBe(201);
    }
    const before = await invitationsOf(organization.id);

    expectLimited(await issue(owner.token, organization.id, fakeEmail()), 3600);
    expectLimited(await resend(owner.token, organization.id, ids[10] ?? ''), 3600);
    expect(await invitationsOf(organization.id)).toEqual(before);
    // Cancel counts against the governance writes, not against the emails.
    expectInvitation(await cancel(owner.token, organization.id, ids[11] ?? ''), 200);
  });
});

describe('authority, scope and state under the locks', () => {
  it.each(['issue', 'cancel', 'resend'] as const)(
    '%s reads the authority under the organization lock: waits for a deactivation, then 403 and nothing written',
    async (route) => {
      const { owner, organization, invitation } = await invited();
      const before = await invitationsOf(organization.id);
      const holder = await openClient();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [
          organization.id,
        ]);
        await holder.query(
          `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
            WHERE id = $1`,
          [organization.membership.id],
        );
        const pending = ROUTES[route](owner.token, organization.id, invitation.id).then(
          (response) => response,
        );
        const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
        expect(wait.waitEventType).toBe('Lock');
        await holder.query('COMMIT');
        expectError(await pending, 'FORBIDDEN', 403);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
      expect(await invitationsOf(organization.id)).toEqual(before);
      expect(await invitationJobsOf(organization.id)).toHaveLength(1);
    },
  );

  it('answers a repeat by another owner with the pending invitation, its inviter and expiry unchanged', async () => {
    const { owner, organization, email, invitation } = await invited();
    const second = await actorIn(organization.id, 'owner');
    const before = await invitationsOf(organization.id);

    const repeat = expectInvitation(
      await issue(second.token, organization.id, email.toUpperCase()),
      200,
    );

    expect(repeat).toEqual(invitation);
    expect(repeat.inviterUserId).toBe(owner.userId);
    expect(await invitationsOf(organization.id)).toEqual(before);
    expect(await invitationJobsOf(organization.id)).toHaveLength(1);
  });

  it('does not count a pending workspace invitation for the same address and role as a duplicate', async () => {
    const { owner, organization } = await ownedOrganization();
    const email = fakeEmail();
    const workspaceId = await insertWorkspace(fixtureClient(), { organizationId: organization.id });
    const workspaceInvitation = await insertInvitation(fixtureClient(), {
      organizationId: organization.id,
      workspaceId,
      email,
      role: 'MEMBER',
      inviterUserId: owner.userId,
    });

    const invitation = expectInvitation(await issue(owner.token, organization.id, email), 201);

    expect(invitation.id).not.toBe(workspaceInvitation);
    expect(await invitationsOf(organization.id)).toEqual([
      expect.objectContaining({ id: workspaceInvitation, workspaceId, status: 'PENDING' }),
      expect.objectContaining({ id: invitation.id, workspaceId: null, status: 'PENDING' }),
    ]);
  });

  it.each(['ACCEPTED', 'INVALIDATED', 'EXPIRED'] as const)(
    'cancel and resend of an invitation that is %s answer 404 and change nothing',
    async (status) => {
      const { owner, organization } = await ownedOrganization();
      const accepted = status === 'ACCEPTED';
      const id = await insertInvitation(fixtureClient(), {
        organizationId: organization.id,
        inviterUserId: owner.userId,
        status,
        acceptedByUserId: accepted ? owner.userId : null,
        acceptedAt: accepted ? new Date() : null,
        closedAt: accepted ? null : new Date(),
      });
      const before = await invitationsOf(organization.id);

      expectError(await cancel(owner.token, organization.id, id), 'NOT_FOUND', 404);
      expectError(await resend(owner.token, organization.id, id), 'NOT_FOUND', 404);

      expect(await invitationsOf(organization.id)).toEqual(before);
      expect(await invitationJobsOf(organization.id)).toEqual([]);
    },
  );

  it.each([
    ['cancel', cancel, 200],
    ['resend', resend, 201],
  ] as const)(
    '%s refuses a malformed invitation ID with its field path and accepts an upper-case one',
    async (_name, command, status) => {
      const { owner, organization, invitation } = await invited();
      const before = await invitationsOf(organization.id);

      expectFields(await command(owner.token, organization.id, 'not-an-id'), [
        'params.invitationId',
      ]);
      expect(await invitationsOf(organization.id)).toEqual(before);

      expectInvitation(
        await command(owner.token, organization.id, invitation.id.toUpperCase()),
        status,
      );
      expect((await invitationsOf(organization.id))[0]).toMatchObject({
        id: invitation.id,
        status: status === 200 ? 'CANCELLED' : 'SUPERSEDED',
      });
    },
  );

  it('orders invitations created at the same time by their ID, page after page', async () => {
    const { owner, organization } = await ownedOrganization();
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(
        await insertInvitation(fixtureClient(), {
          organizationId: organization.id,
          inviterUserId: owner.userId,
          // Addresses sort in the reverse of the ID order, so a read through an index on the
          // address does not return the ID order by chance.
          email: `${String(3 - index)}-${fakeEmail()}`,
        }),
      );
    }
    // Written again from the highest ID down with one time, so a scan meets them in the reverse
    // of their ID order: a list that broke the tie by anything but the ID would page them wrongly.
    await fixtureClient().query(
      `WITH removed AS (DELETE FROM invitations WHERE organization_id = $1 RETURNING *)
       INSERT INTO invitations SELECT * FROM removed ORDER BY id DESC`,
      [organization.id],
    );
    await fixtureClient().query(
      "UPDATE invitations SET created_at = '2026-11-30T15:00:00Z' WHERE organization_id = $1",
      [organization.id],
    );

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const query: Record<string, string> = { limit: '1' };
      if (cursor !== null) query.cursor = cursor;
      const body = pageOfInvitations.parse(
        (await as(owner.token).get(invitationsPath(organization.id)).query(query)).body,
      );
      seen.push(...body.data.map((item) => item.id));
      if (!body.meta.hasMore) break;
      cursor = body.meta.nextCursor;
    }
    expect(seen).toEqual([...ids].sort());
  });
});

describe('the governance.write limit', () => {
  it('counts cancel together with the organization update', async () => {
    const { owner, organization, invitation } = await invited();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      expect(
        (
          await as(owner.token)
            .patch(`/organizations/${organization.id}`)
            .send({ name: uniqueName() })
        ).status,
      ).toBe(200);
    }

    expectLimited(await cancel(owner.token, organization.id, invitation.id), 3600);

    expect((await invitationsOf(organization.id))[0]).toMatchObject({
      id: invitation.id,
      status: 'PENDING',
    });
  });
});

it('never logs an email address, an organization name, a token or a cookie', () => {
  expectNoSecretLogged();
});
