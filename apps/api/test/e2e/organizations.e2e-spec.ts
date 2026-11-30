// The organization routes through HTTP on real PostgreSQL: creation in one transaction (FR-03),
// the answer to every caller state (no current episode 404, DEACTIVATED 403), the tenant boundary,
// cursor pages, the update's authority read under the organization row lock (System Design
// §4.8.3), the rate limits and the log events.
import {
  organizationMemberSchema,
  organizationSchema,
  paginatedEnvelopeSchema,
  TEXT_LIMITS,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import type { z } from 'zod';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { insertOrganization, insertOrganizationMembership } from '../support/fixtures';
import {
  ACTOR_STATES,
  type ActorState,
  account,
  actorIn,
  api,
  as,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectOrganization,
  fixtureClient,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  uniqueDescription,
  uniqueName,
  useTransactionHooks,
  verifiedAccount,
  WARN,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const pageOfOrganizations = paginatedEnvelopeSchema(organizationSchema);
/** Every field of an organization log line: IDs and an outcome, nothing a user typed. */
const LOG_FIELDS = [
  'event',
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
const pageOfMembers = paginatedEnvelopeSchema(organizationMemberSchema);

/** The items and the cursor meta of a page, after checking the envelope against the contract. */
function expectPage<S extends typeof pageOfOrganizations | typeof pageOfMembers>(
  response: Response,
  schema: S,
): { items: z.output<S>['data']; nextCursor: string | null; hasMore: boolean; limit: number } {
  expect(response.status).toBe(200);
  const body = schema.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return { items: body.data, ...body.meta };
}

interface Counts {
  organizations: number;
  memberships: number;
  events: number;
}

/** What `userId` created: organizations, episodes and membership events. */
async function createdBy(userId: string): Promise<Counts> {
  const [row] = await testDb().prisma.$queryRaw<
    { organizations: bigint; memberships: bigint; events: bigint }[]
  >`
    SELECT (SELECT count(*) FROM organizations WHERE created_by_user_id = ${userId}::uuid) AS organizations,
           (SELECT count(*) FROM organization_memberships WHERE user_id = ${userId}::uuid) AS memberships,
           (SELECT count(*) FROM membership_events WHERE actor_user_id = ${userId}::uuid) AS events`;
  return {
    organizations: Number(row?.organizations),
    memberships: Number(row?.memberships),
    events: Number(row?.events),
  };
}

async function storedName(organizationId: string): Promise<string | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ name: string }[]>`
    SELECT name FROM organizations WHERE id = ${organizationId}::uuid`;
  return row?.name;
}

async function setJoinedAt(episodeId: string | null, time: string): Promise<void> {
  await fixtureClient().query('UPDATE organization_memberships SET joined_at = $1 WHERE id = $2', [
    time,
    episodeId,
  ]);
}

/**
 * Rewrites the rows from the highest ID down, so their physical order is the reverse of their ID
 * order: a list that sorted equal join times by anything but the ID would page them wrongly.
 */
async function rewriteInReverse(episodeIds: readonly (string | null)[]): Promise<void> {
  for (const id of [...episodeIds].reverse()) {
    await fixtureClient().query(
      'UPDATE organization_memberships SET joined_at = joined_at WHERE id = $1',
      [id],
    );
  }
}

/** The item IDs of every page of a list, following `nextCursor` until the last page. */
async function walk(token: string, path: string, limit: number): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | null = null;
  for (;;) {
    const query: Record<string, string> = { limit: String(limit) };
    if (cursor !== null) query.cursor = cursor;
    const response = await as(token).get(path).query(query);
    const page =
      path === '/organizations'
        ? expectPage(response, pageOfOrganizations)
        : expectPage(response, pageOfMembers);
    expect(page.limit).toBe(limit);
    pages.push(page.items.map((item) => item.id));
    if (!page.hasMore) {
      expect(page.nextCursor).toBeNull();
      return pages;
    }
    expect(pages.length).toBeLessThan(20);
    cursor = page.nextCursor;
  }
}

/** Every request of one route, by the caller's session token and an organization ID. */
type Route = (token: string, organizationId: string) => Promise<Response>;

const ROUTES: Record<'read' | 'update' | 'members', Route> = {
  read: (token, id) => as(token).get(`/organizations/${id}`),
  update: (token, id) => as(token).patch(`/organizations/${id}`).send({ name: uniqueName() }),
  members: (token, id) => as(token).get(`/organizations/${id}/members`),
};

/** The same requests with no session cookie. */
const WITHOUT_SESSION: Record<keyof typeof ROUTES, (organizationId: string) => Promise<Response>> =
  {
    read: (id) => api().get(`/organizations/${id}`),
    update: (id) => api().patch(`/organizations/${id}`).send({ name: uniqueName() }),
    members: (id) => api().get(`/organizations/${id}/members`),
  };

describe('POST /organizations', () => {
  it('commits one organization, one OWNER episode without an invitation and one JOINED event', async () => {
    const creator = await verifiedAccount();
    const mark = logMark();
    const name = uniqueName();
    const organization = expectOrganization(
      await as(creator.token)
        .post('/organizations')
        .send({ name: `  ${name}  ` }),
      201,
    );
    expect(organization).toMatchObject({
      name,
      description: null,
      membership: { role: 'OWNER', status: 'ACTIVE', deactivatedAt: null },
    });

    const prisma = testDb().prisma;
    const organizations = await prisma.$queryRaw<
      { id: string; name: string; description: string | null; createdByUserId: string }[]
    >`
      SELECT id, name, description, created_by_user_id AS "createdByUserId"
        FROM organizations WHERE created_by_user_id = ${creator.userId}::uuid`;
    expect(organizations).toEqual([
      { id: organization.id, name, description: null, createdByUserId: creator.userId },
    ]);
    const episodes = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT id, organization_id AS "organizationId", role::text AS role, status::text AS status,
             end_reason AS "endReason", accepted_invitation_id AS "acceptedInvitationId",
             deactivated_at AS "deactivatedAt", ended_at AS "endedAt"
        FROM organization_memberships WHERE user_id = ${creator.userId}::uuid`;
    expect(episodes).toEqual([
      {
        id: organization.membership.id,
        organizationId: organization.id,
        role: 'OWNER',
        status: 'ACTIVE',
        endReason: null,
        acceptedInvitationId: null,
        deactivatedAt: null,
        endedAt: null,
      },
    ]);
    const events = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT organization_membership_id AS "membershipId", workspace_membership_id AS "workspaceMembershipId",
             actor_user_id AS "actorUserId", event_type::text AS "eventType", invitation_id AS "invitationId"
        FROM membership_events e
        JOIN organization_memberships m ON m.id = e.organization_membership_id
       WHERE m.organization_id = ${organization.id}::uuid`;
    expect(events).toEqual([
      {
        membershipId: organization.membership.id,
        workspaceMembershipId: null,
        actorUserId: creator.userId,
        eventType: 'JOINED',
        invitationId: null,
      },
    ]);

    const lines = logged('organization.create', mark);
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
    expect(lines[0]).toMatchObject({
      level: INFO,
      outcome: 'OK',
      userId: creator.userId,
      organizationId: organization.id,
    });
    expect(JSON.stringify(lines)).not.toContain(name);
  });

  it('stores the description trimmed', async () => {
    const creator = await verifiedAccount();
    const description = uniqueDescription();
    const organization = expectOrganization(
      await as(creator.token)
        .post('/organizations')
        .send({ name: uniqueName(), description: `  ${description}  ` }),
      201,
    );
    expect(organization.description).toBe(description);
  });

  it('commits nothing when the transaction fails before COMMIT', async () => {
    const creator = await verifiedAccount();
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'organization.create') throw new Error('injected before COMMIT');
      },
    });
    expectError(
      await as(creator.token).post('/organizations').send({ name: uniqueName() }),
      'INTERNAL_ERROR',
      500,
    );
    expect(await createdBy(creator.userId)).toEqual({
      organizations: 0,
      memberships: 0,
      events: 0,
    });
  });

  it.each(ACTOR_STATES)(
    'is allowed for a caller who is %s in another organization',
    async (state) => {
      const { organization } = await ownedOrganization();
      const caller = await actorIn(organization.id, state);
      const created = expectOrganization(
        await as(caller.token).post('/organizations').send({ name: uniqueName() }),
        201,
      );
      expect(created.membership.role).toBe('OWNER');
    },
  );

  it('answers 400 with field paths', async () => {
    const caller = await verifiedAccount();
    expectFields(await as(caller.token).post('/organizations').send({}), ['body.name']);
    expectFields(
      await as(caller.token)
        .post('/organizations')
        .send({
          name: 'x'.repeat(TEXT_LIMITS.organizationName + 1),
          description: 7,
          organizationId: uuidv7(),
        }),
      ['body.description', 'body.name', 'body.organizationId'],
    );
    expect(await createdBy(caller.userId)).toEqual({ organizations: 0, memberships: 0, events: 0 });
  });

  it('answers 401 without a session and 403 for an unverified email', async () => {
    expectError(
      await api().post('/organizations').send({ name: uniqueName() }),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    expectError(
      await as(unverified.token).post('/organizations').send({ name: uniqueName() }),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expect(await createdBy(unverified.userId)).toEqual({
      organizations: 0,
      memberships: 0,
      events: 0,
    });
  });

  it('allows 10 creations per account in an hour, then answers 429', async () => {
    const caller = await verifiedAccount();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expectOrganization(
        await as(caller.token).post('/organizations').send({ name: uniqueName() }),
        201,
      );
    }
    expectLimited(await as(caller.token).post('/organizations').send({ name: uniqueName() }), 3600);
    expect((await createdBy(caller.userId)).organizations).toBe(10);
    // Another account has its own counter.
    const other = await verifiedAccount();
    expectOrganization(
      await as(other.token).post('/organizations').send({ name: uniqueName() }),
      201,
    );
  });
});

describe('GET /organizations', () => {
  it('lists the current episodes with role and status, a DEACTIVATED one included, an ENDED one not', async () => {
    const caller = await verifiedAccount();
    const own = expectOrganization(
      await as(caller.token).post('/organizations').send({ name: uniqueName() }),
      201,
    );
    const { organization: deactivatedIn } = await ownedOrganization();
    const { organization: memberIn } = await ownedOrganization();
    const { organization: endedIn } = await ownedOrganization();
    const strangerTo = await ownedOrganization();
    const client = fixtureClient();
    await insertOrganizationMembership(client, {
      organizationId: deactivatedIn.id,
      userId: caller.userId,
      status: 'DEACTIVATED',
      deactivatedAt: new Date(),
    });
    await insertOrganizationMembership(client, {
      organizationId: memberIn.id,
      userId: caller.userId,
    });
    await insertOrganizationMembership(client, {
      organizationId: endedIn.id,
      userId: caller.userId,
      status: 'ENDED',
      endReason: 'LEFT',
      endedAt: new Date(),
    });

    const page = expectPage(await as(caller.token).get('/organizations'), pageOfOrganizations);
    expect(page).toMatchObject({ nextCursor: null, hasMore: false, limit: 50 });
    expect(
      page.items.map((item) => [item.id, item.membership.role, item.membership.status]),
    ).toEqual([
      [own.id, 'OWNER', 'ACTIVE'],
      [deactivatedIn.id, 'MEMBER', 'DEACTIVATED'],
      [memberIn.id, 'MEMBER', 'ACTIVE'],
    ]);
    expect(page.items.map((item) => item.id)).not.toContain(strangerTo.organization.id);
    expect(page.items[1]?.membership.deactivatedAt).not.toBeNull();
  });

  it('pages with a cursor in join order, by microseconds a Date cannot hold, then by ID', async () => {
    const caller = await verifiedAccount();
    const client = fixtureClient();
    // Three episodes in one millisecond (only the microseconds differ), then six with one time.
    const times = [
      '2026-11-30 10:00:00.000300+00',
      '2026-11-30 10:00:00.000100+00',
      '2026-11-30 10:00:00.000200+00',
      ...Array<string>(6).fill('2026-11-30 11:00:00+00'),
    ];
    const organizations: string[] = [];
    const episodes: string[] = [];
    for (const time of times) {
      const organizationId = await insertOrganization(client);
      organizations.push(organizationId);
      const episodeId = await insertOrganizationMembership(client, {
        organizationId,
        userId: caller.userId,
      });
      episodes.push(episodeId);
      await setJoinedAt(episodeId, time);
    }
    await rewriteInReverse(episodes.slice(3));
    const pages = await walk(caller.token, '/organizations', 2);
    expect(pages.map((page) => page.length)).toEqual([2, 2, 2, 2, 1]);
    expect(pages.flat()).toEqual([
      organizations[1],
      organizations[2],
      organizations[0],
      ...organizations.slice(3),
    ]);
  });

  it('takes the cursor in upper case and after its episode ended', async () => {
    const caller = await verifiedAccount();
    const first = expectOrganization(
      await as(caller.token).post('/organizations').send({ name: uniqueName() }),
      201,
    );
    const second = expectOrganization(
      await as(caller.token).post('/organizations').send({ name: uniqueName() }),
      201,
    );
    const cursor = first.membership.id;
    const next = expectPage(
      await as(caller.token)
        .get('/organizations')
        .query({ limit: '1', cursor: cursor.toUpperCase() }),
      pageOfOrganizations,
    );
    expect(next.items.map((item) => item.id)).toEqual([second.id]);
    // The episode behind the cursor ends between two pages: the next page still follows it.
    await fixtureClient().query(
      `UPDATE organization_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
        WHERE id = $1`,
      [cursor],
    );
    const after = expectPage(
      await as(caller.token).get('/organizations').query({ limit: '1', cursor }),
      pageOfOrganizations,
    );
    expect(after.items.map((item) => item.id)).toEqual([second.id]);
  });

  it('answers 400 for a limit above the maximum, a malformed cursor and a cursor not in the list', async () => {
    const { owner } = await ownedOrganization();
    const other = await ownedOrganization();
    expectFields(await as(owner.token).get('/organizations').query({ limit: '101' }), [
      'query.limit',
    ]);
    expectFields(await as(owner.token).get('/organizations').query({ cursor: 'abc' }), [
      'query.cursor',
    ]);
    expectFields(
      await as(owner.token)
        .get('/organizations')
        .query({ cursor: other.organization.membership.id }),
      ['query.cursor'],
    );
    expectFields(await as(owner.token).get('/organizations').query({ cursor: uuidv7() }), [
      'query.cursor',
    ]);
    expectFields(await as(owner.token).get('/organizations').query({ page: '2' }), ['query.page']);
  });

  it('answers 401 without a session and 403 for an unverified email', async () => {
    expectError(await api().get('/organizations'), 'UNAUTHENTICATED', 401);
    expectError(await as((await account()).token).get('/organizations'), 'EMAIL_NOT_VERIFIED', 403);
  });
});

// Who may read, update and list members: no current episode answers 404, a DEACTIVATED one 403;
// an active MEMBER only reads; an active OWNER does all three.
const MATRIX: Record<keyof typeof ROUTES, Record<ActorState, [number, string]>> = {
  read: {
    none: [404, 'NOT_FOUND'],
    ended: [404, 'NOT_FOUND'],
    deactivated: [403, 'FORBIDDEN'],
    member: [200, 'OK'],
    owner: [200, 'OK'],
  },
  update: {
    none: [404, 'NOT_FOUND'],
    ended: [404, 'NOT_FOUND'],
    deactivated: [403, 'FORBIDDEN'],
    member: [403, 'FORBIDDEN'],
    owner: [200, 'OK'],
  },
  members: {
    none: [404, 'NOT_FOUND'],
    ended: [404, 'NOT_FOUND'],
    deactivated: [403, 'FORBIDDEN'],
    member: [403, 'FORBIDDEN'],
    owner: [200, 'OK'],
  },
};

describe.each(Object.keys(ROUTES) as (keyof typeof ROUTES)[])('%s', (routeName) => {
  const route = ROUTES[routeName];

  it.each(ACTOR_STATES)('answers a caller who is %s as the matrix says', async (state) => {
    const { organization } = await ownedOrganization();
    const caller = await actorIn(organization.id, state);
    const nameBefore = await storedName(organization.id);
    const response = await route(caller.token, organization.id);
    const [status, code] = MATRIX[routeName][state];
    if (code === 'OK') {
      expect(response.status).toBe(status);
    } else {
      expectError(response, code as 'NOT_FOUND' | 'FORBIDDEN', status);
      expect(await storedName(organization.id)).toBe(nameBefore);
    }
  });

  it('answers an upper-case ID as the same ID', async () => {
    const { owner, organization } = await ownedOrganization();
    expect((await route(owner.token, organization.id.toUpperCase())).status).toBe(200);
  });

  it('answers 404 to the owner of another organization', async () => {
    const { owner } = await ownedOrganization();
    const { organization } = await ownedOrganization();
    expectError(await route(owner.token, organization.id), 'NOT_FOUND', 404);
    expectError(await route(owner.token, uuidv7()), 'NOT_FOUND', 404);
  });

  it('answers 400 for a malformed ID, 401 without a session and 403 for an unverified email', async () => {
    const { owner, organization } = await ownedOrganization();
    expectFields(await route(owner.token, 'not-an-id'), ['params.organizationId']);
    expectError(await WITHOUT_SESSION[routeName](organization.id), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: unverified.userId,
      role: 'OWNER',
    });
    expectError(await route(unverified.token, organization.id), 'EMAIL_NOT_VERIFIED', 403);
  });
});

describe('GET /organizations/:organizationId', () => {
  it('returns the organization with the caller membership', async () => {
    const { organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const read = expectOrganization(
      await as(member.token).get(`/organizations/${organization.id}`),
      200,
    );
    expect(read).toMatchObject({
      id: organization.id,
      name: organization.name,
      membership: { id: member.episodeId, role: 'MEMBER', status: 'ACTIVE' },
    });
  });
});

describe('PATCH /organizations/:organizationId', () => {
  it('updates the name and the description, and null clears the description', async () => {
    const { owner, organization } = await ownedOrganization();
    const mark = logMark();
    const name = uniqueName();
    const description = uniqueDescription();
    const updated = expectOrganization(
      await as(owner.token)
        .patch(`/organizations/${organization.id}`)
        .send({ name: ` ${name} `, description }),
      200,
    );
    expect(updated).toMatchObject({ id: organization.id, name, description });
    const [stamps] = await testDb().prisma.$queryRaw<{ moved: boolean }[]>`
      SELECT updated_at > created_at AS moved FROM organizations WHERE id = ${organization.id}::uuid`;
    expect(stamps?.moved).toBe(true);
    const cleared = expectOrganization(
      await as(owner.token).patch(`/organizations/${organization.id}`).send({ description: null }),
      200,
    );
    expect(cleared).toMatchObject({ name, description: null });
    const lines = logged('organization.update', mark);
    for (const line of lines) expect(Object.keys(line).sort()).toEqual(LOG_FIELDS);
    expect(
      lines.map((line) => [line.level, line.outcome, line.userId, line.organizationId]),
    ).toEqual([
      [INFO, 'OK', owner.userId, organization.id],
      [INFO, 'OK', owner.userId, organization.id],
    ]);
    expect(JSON.stringify(lines)).not.toContain(name);
  });

  it('keeps the description when only the name changes, and the name when only the description does', async () => {
    const owner = await verifiedAccount();
    const kept = uniqueDescription();
    const changed = uniqueDescription();
    const organization = expectOrganization(
      await as(owner.token).post('/organizations').send({ name: uniqueName(), description: kept }),
      201,
    );
    const name = uniqueName();
    expect(
      expectOrganization(
        await as(owner.token).patch(`/organizations/${organization.id}`).send({ name }),
        200,
      ),
    ).toMatchObject({ name, description: kept });
    expect(
      expectOrganization(
        await as(owner.token)
          .patch(`/organizations/${organization.id}`)
          .send({ description: changed }),
        200,
      ),
    ).toMatchObject({ name, description: changed });
    const [stored] = await testDb().prisma.$queryRaw<{ name: string; description: string }[]>`
      SELECT name, description FROM organizations WHERE id = ${organization.id}::uuid`;
    expect(stored).toEqual({ name, description: changed });
  });

  it('logs a refusal with its code', async () => {
    const { organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const stranger = await verifiedAccount();
    const mark = logMark();
    await ROUTES.update(member.token, organization.id);
    await ROUTES.update(stranger.token, organization.id);
    expect(
      logged('organization.update', mark).map((line) => [line.level, line.outcome, line.userId]),
    ).toEqual([
      [WARN, 'FORBIDDEN', member.userId],
      [WARN, 'NOT_FOUND', stranger.userId],
    ]);
  });

  it('answers 400 for an empty body and an unknown key', async () => {
    const { owner, organization } = await ownedOrganization();
    expectFields(await as(owner.token).patch(`/organizations/${organization.id}`).send({}), [
      'body',
    ]);
    expectFields(
      await as(owner.token)
        .patch(`/organizations/${organization.id}`)
        .send({ name: ' ', createdByUserId: uuidv7() }),
      ['body.createdByUserId', 'body.name'],
    );
    expect(await storedName(organization.id)).toBe(organization.name);
  });

  it('takes the organization row FOR UPDATE and no other lock', async () => {
    const { owner, organization } = await ownedOrganization();
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === 'organization.update') locks.push(event);
      },
    });
    expectOrganization(await ROUTES.update(owner.token, organization.id), 200);
    // A stranger's refusal is decided under the same lock: there is no check before it.
    const stranger = await verifiedAccount();
    expectError(await ROUTES.update(stranger.token, organization.id), 'NOT_FOUND', 404);
    const lock = {
      level: 'organization',
      table: 'organizations',
      ids: [organization.id],
      mode: 'UPDATE',
    };
    expect(locks.map(({ level, table, ids, mode }) => ({ level, table, ids, mode }))).toEqual([
      lock,
      lock,
    ]);
  });

  it('reads the authority under the lock: waits for a deactivation, then answers 403', async () => {
    const { owner, organization } = await ownedOrganization();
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
      // supertest sends a request only once it is awaited or then'd.
      const update = ROUTES.update(owner.token, organization.id).then((response) => response);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      await holder.query('COMMIT');
      expectError(await update, 'FORBIDDEN', 403);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await storedName(organization.id)).toBe(organization.name);
  });

  it('allows 120 governance writes per account in an hour, then answers 429', async () => {
    const { owner, organization } = await ownedOrganization();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      expect((await ROUTES.update(owner.token, organization.id)).status).toBe(200);
    }
    const name = await storedName(organization.id);
    expectLimited(await ROUTES.update(owner.token, organization.id), 3600);
    expect(await storedName(organization.id)).toBe(name);
  });
});

describe('GET /organizations/:organizationId/members', () => {
  it('lists the current episodes of this organization with the member fields', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const deactivated = await actorIn(organization.id, 'deactivated');
    await actorIn(organization.id, 'ended');
    const outsider = await ownedOrganization();
    await actorIn(outsider.organization.id, 'member');

    const page = expectPage(
      await as(owner.token).get(`/organizations/${organization.id}/members`),
      pageOfMembers,
    );
    expect(page).toMatchObject({ hasMore: false, nextCursor: null, limit: 50 });
    expect(
      page.items.map((item) => [item.id, item.userId, item.email, item.role, item.status]),
    ).toEqual([
      [organization.membership.id, owner.userId, owner.email, 'OWNER', 'ACTIVE'],
      [member.episodeId, member.userId, member.email, 'MEMBER', 'ACTIVE'],
      [deactivated.episodeId, deactivated.userId, deactivated.email, 'OWNER', 'DEACTIVATED'],
    ]);
    expect(page.items.every((item) => item.name.length > 0)).toBe(true);
  });

  it('orders by join time, then by ID, across pages', async () => {
    const { owner, organization } = await ownedOrganization();
    const late = await actorIn(organization.id, 'member');
    // Episodes inserted in the reverse order of their users, so neither the user order nor the
    // physical order matches the episode ID order the list must use for equal times.
    const users: string[] = [];
    for (let index = 0; index < 6; index += 1) users.push((await verifiedAccount()).userId);
    const tied: string[] = [];
    for (const userId of users.reverse()) {
      tied.push(
        await insertOrganizationMembership(fixtureClient(), {
          organizationId: organization.id,
          userId,
        }),
      );
    }
    await setJoinedAt(organization.membership.id, '2026-11-30 09:00:00+00');
    await setJoinedAt(late.episodeId, '2026-11-30 12:00:00+00');
    for (const id of tied) await setJoinedAt(id, '2026-11-30 10:00:00+00');
    await rewriteInReverse(tied);

    const pages = await walk(owner.token, `/organizations/${organization.id}/members`, 2);
    expect(pages.flat()).toEqual([organization.membership.id, ...tied, late.episodeId]);
  });

  it('checks the caller before the cursor', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const stranger = await verifiedAccount();
    const path = `/organizations/${organization.id}/members`;
    const other = await ownedOrganization();
    for (const cursor of [organization.membership.id, other.organization.membership.id]) {
      expectError(await as(stranger.token).get(path).query({ cursor }), 'NOT_FOUND', 404);
      expectError(await as(member.token).get(path).query({ cursor }), 'FORBIDDEN', 403);
    }
    expect(
      (
        await as(owner.token)
          .get(path)
          .query({ cursor: member.episodeId ?? '' })
      ).status,
    ).toBe(200);
  });

  it('pages with a cursor and refuses a cursor of another organization', async () => {
    const { owner, organization } = await ownedOrganization();
    const members = [
      await actorIn(organization.id, 'member'),
      await actorIn(organization.id, 'member'),
    ];
    const path = `/organizations/${organization.id}/members`;

    const first = expectPage(await as(owner.token).get(path).query({ limit: '2' }), pageOfMembers);
    expect(first).toMatchObject({ hasMore: true, nextCursor: members[0]?.episodeId, limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual([
      organization.membership.id,
      members[0]?.episodeId,
    ]);
    // The episode behind the cursor ends between two pages: the next page still follows it.
    await fixtureClient().query(
      `UPDATE organization_memberships SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now()
        WHERE id = $1`,
      [members[0]?.episodeId],
    );
    const last = expectPage(
      await as(owner.token)
        .get(path)
        .query({ limit: '2', cursor: first.nextCursor ?? '' }),
      pageOfMembers,
    );
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    expect(last.items.map((item) => item.id)).toEqual([members[1]?.episodeId]);

    const other = await ownedOrganization();
    expectFields(
      await as(owner.token).get(path).query({ cursor: other.organization.membership.id }),
      ['query.cursor'],
    );
    expectFields(await as(owner.token).get(path).query({ limit: '101' }), ['query.limit']);
    expectFields(await as(owner.token).get(path).query({ cursor: 'abc' }), ['query.cursor']);
  });
});

it('never logs an email address, an organization name or description, a password, a token or a cookie', () => {
  expectNoSecretLogged();
});
