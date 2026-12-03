// The workspace creation and read routes through HTTP on real PostgreSQL: creation of a pending
// workspace with its six labels and nothing else in one transaction (FR-06), the answer to every
// caller state at organization and at workspace scope (FR-10), the tenant boundary, cursor pages,
// the creation's authority read under the organization row FOR SHARE (System Design §4.8.3), the
// rate limit and the log event.
import { paginatedEnvelopeSchema, workspaceSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { setTransactionHooks } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertOrganizationMembership,
  insertWorkspace,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  ACTOR_STATES,
  type ActorState,
  account,
  actorIn,
  api,
  as,
  createdWorkspace,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectWorkspace,
  fixtureClient,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  organizationSnapshot,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  uniqueDescription,
  uniqueWorkspaceName,
  useTransactionHooks,
  verifiedAccount,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceEpisodesOf,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const pageOfWorkspaces = paginatedEnvelopeSchema(workspaceSchema);

/** Every field of a successful creation's log line: IDs and an outcome, nothing a user typed. */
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
  'workspaceId',
].sort();

const SEEDED_LABELS: [string, string][] = [
  ['TO_DO', 'To Do'],
  ['IN_PROGRESS', 'In Progress'],
  ['AWAITING_REVIEW', 'Awaiting Review'],
  ['IN_REVIEW', 'In Review'],
  ['DONE', 'Done'],
  ['CANCELLED', 'Cancelled'],
];

const create = (token: string, organizationId: string, body: object = {}) =>
  as(token)
    .post(`/organizations/${organizationId}/workspaces`)
    .send({ name: uniqueWorkspaceName(), ...body });

/** The items and the cursor meta of a page, after checking the envelope against the contract. */
function expectPage(response: Response) {
  expect(response.status).toBe(200);
  const body = pageOfWorkspaces.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return { items: body.data, ...body.meta };
}

/** The organization's workspace rows and their labels, with every column the creation writes. */
async function storedWorkspaces(organizationId: string) {
  return testDb().prisma.$queryRaw<
    {
      id: string;
      name: string;
      description: string | null;
      status: string;
      activatedAt: Date | null;
      reviewRequired: boolean;
      firstCardCreatedAt: Date | null;
      timezone: string;
      createdByUserId: string;
      labels: [string, string][] | null;
    }[]
  >`
    SELECT w.id, w.name, w.description, w.status::text AS status,
           w.activated_at AS "activatedAt", w.review_required AS "reviewRequired",
           w.first_card_created_at AS "firstCardCreatedAt", w.timezone,
           w.created_by_user_id AS "createdByUserId",
           (SELECT jsonb_agg(jsonb_build_array(l.status::text, l.display_name) ORDER BY l.status)
              FROM workspace_status_labels l WHERE l.workspace_id = w.id) AS labels
      FROM workspaces w WHERE w.organization_id = ${organizationId}::uuid
     ORDER BY w.id`;
}

/** Every label row of the organization's workspaces: the snapshot does not hold them. */
async function labelCount(organizationId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) FROM workspace_status_labels l
      JOIN workspaces w ON w.id = l.workspace_id
     WHERE w.organization_id = ${organizationId}::uuid`;
  return Number(row?.count);
}

/** The item IDs of every page of a list, following `nextCursor` until the last page. */
async function walk(token: string, path: string, limit: number): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | null = null;
  for (;;) {
    const query: Record<string, string> = { limit: String(limit) };
    if (cursor !== null) query.cursor = cursor;
    const page = expectPage(await as(token).get(path).query(query));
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

describe('POST /organizations/:organizationId/workspaces', () => {
  it('commits one pending workspace with review disabled and its six labels, and nothing else', async () => {
    const { owner, organization } = await ownedOrganization();
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();
    const name = uniqueWorkspaceName();
    const description = uniqueDescription();

    const workspace = expectWorkspace(
      await as(owner.token)
        .post(`/organizations/${organization.id}/workspaces`)
        .send({ name: `  ${name}  `, description, timezone: 'US/Pacific' }),
      201,
    );

    expect(workspace).toEqual({
      id: workspace.id,
      organizationId: organization.id,
      name,
      description,
      status: 'PENDING_ACTIVATION',
      activatedAt: null,
      reviewRequired: false,
      reviewPolicyLocked: false,
      timezone: 'America/Los_Angeles',
      membership: null,
      labels: Object.fromEntries(SEEDED_LABELS) as typeof workspace.labels,
    });
    expect(await storedWorkspaces(organization.id)).toEqual([
      {
        id: workspace.id,
        name,
        description,
        status: 'PENDING_ACTIVATION',
        activatedAt: null,
        reviewRequired: false,
        firstCardCreatedAt: null,
        timezone: 'America/Los_Angeles',
        createdByUserId: owner.userId,
        labels: SEEDED_LABELS,
      },
    ]);
    // Only the workspace row is new: no episode for the creator, no invitation, no event.
    const after = await organizationSnapshot(organization.id);
    expect([after[0], ...after.slice(2)]).toEqual([before[0], ...before.slice(2)]);
    expect(await workspaceEpisodesOf(owner.userId)).toEqual([]);

    const lines = logged('workspace.create', mark);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: INFO,
      outcome: 'OK',
      userId: owner.userId,
      organizationId: organization.id,
      workspaceId: workspace.id,
    });
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(LOG_FIELDS);
  });

  it('stores UTC without a timezone and null for a blank description', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspace = await createdWorkspace(owner.token, organization.id, { description: '  ' });
    expect(workspace).toMatchObject({ timezone: 'UTC', description: null });
    expect(await storedWorkspaces(organization.id)).toMatchObject([
      { timezone: 'UTC', description: null },
    ]);
  });

  it.each([
    ['UTC', 'UTC'],
    ['Asia/Jakarta', 'Asia/Jakarta'],
  ])('stores the timezone %p as %p', async (timezone, stored) => {
    const { owner, organization } = await ownedOrganization();
    expect(await createdWorkspace(owner.token, organization.id, { timezone })).toMatchObject({
      timezone: stored,
    });
  });

  it('answers 400 with the field paths and commits nothing for an invalid body', async () => {
    const { owner, organization } = await ownedOrganization();
    const path = `/organizations/${organization.id}/workspaces`;
    expectFields(await as(owner.token).post(path).send({}), ['body.name']);
    expectFields(
      await as(owner.token)
        .post(path)
        .send({ name: ' ', timezone: 'Bogus/Zone', reviewRequired: true }),
      ['body.name', 'body.reviewRequired', 'body.timezone'],
    );
    expectFields(await as(owner.token).post(path).send({ name: 'D', timezone: '' }), [
      'body.timezone',
    ]);
    expectFields(await as(owner.token).post(path).send({ name: 'D', timezone: '+07:00' }), [
      'body.timezone',
    ]);
    expect(await storedWorkspaces(organization.id)).toEqual([]);
  });

  it('leaves no workspace and no label when the transaction fails before COMMIT', async () => {
    const { owner, organization } = await ownedOrganization();
    const mark = logMark();
    let failed = 0;
    const restore = setTransactionHooks({
      beforeCommit: (event) => {
        if (event.label !== 'workspace.create') return;
        failed += 1;
        throw new Error('fake-failure-before-commit');
      },
    });
    try {
      expectError(await create(owner.token, organization.id), 'INTERNAL_ERROR', 500);
    } finally {
      restore();
    }
    expect(failed).toBe(1);
    expect(await storedWorkspaces(organization.id)).toEqual([]);
    expect(await labelCount(organization.id)).toBe(0);
    expect(logged('workspace.create', mark)).toEqual([]);
  });

  // Who may create: only an active OWNER of the organization (FR-06).
  const CREATE: Record<ActorState, [number, 'NOT_FOUND' | 'FORBIDDEN' | 'OK']> = {
    none: [404, 'NOT_FOUND'],
    ended: [404, 'NOT_FOUND'],
    deactivated: [403, 'FORBIDDEN'],
    member: [403, 'FORBIDDEN'],
    owner: [201, 'OK'],
  };

  it.each(ACTOR_STATES)('answers a caller who is %s as the matrix says', async (state) => {
    const { organization } = await ownedOrganization();
    const caller = await actorIn(organization.id, state);
    const before = await organizationSnapshot(organization.id);
    const mark = logMark();
    const response = await create(caller.token, organization.id);
    const [status, code] = CREATE[state];
    if (code === 'OK') {
      expectWorkspace(response, 201);
      // The caller is a second owner, not the organization's creator.
      expect((await storedWorkspaces(organization.id))[0]?.createdByUserId).toBe(caller.userId);
      return;
    }
    expectError(response, code, status);
    expect(await organizationSnapshot(organization.id)).toEqual(before);
    expect(await labelCount(organization.id)).toBe(0);
    expect(
      logged('workspace.create', mark).map((line) => [line.level, line.outcome, line.userId]),
    ).toEqual([[WARN, code, caller.userId]]);
  });

  it('answers 404 to the owner of another organization and for an unknown organization', async () => {
    const { owner } = await ownedOrganization();
    const { organization } = await ownedOrganization();
    expectError(await create(owner.token, organization.id), 'NOT_FOUND', 404);
    expectError(await create(owner.token, uuidv7()), 'NOT_FOUND', 404);
    expect(await storedWorkspaces(organization.id)).toEqual([]);
  });

  it('takes the organization row FOR SHARE and no other lock, also for a refusal', async () => {
    const { owner, organization } = await ownedOrganization();
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === 'workspace.create') locks.push(event);
      },
    });
    expectWorkspace(await create(owner.token, organization.id), 201);
    const member = await actorIn(organization.id, 'member');
    expectError(await create(member.token, organization.id), 'FORBIDDEN', 403);
    const lock = {
      level: 'organization',
      table: 'organizations',
      ids: [organization.id],
      mode: 'SHARE',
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
      const creation = create(owner.token, organization.id).then((response) => response);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      await holder.query('COMMIT');
      expectError(await creation, 'FORBIDDEN', 403);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await storedWorkspaces(organization.id)).toEqual([]);
    expect(await labelCount(organization.id)).toBe(0);
  });

  it('stamps the workspace and its labels with one time read after the lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const holder = await openClient();
    let released: string | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [
        organization.id,
      ]);
      const creation = create(owner.token, organization.id).then((response) => response);
      await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      const { rows } = await holder.query<{ at: string }>('SELECT clock_timestamp()::text AS at');
      released = rows[0]?.at;
      await holder.query('COMMIT');
      expectWorkspace(await creation, 201);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    // Compared in the database, so the microseconds a JavaScript Date drops still count.
    const [stamps] = await testDb().prisma.$queryRaw<
      { afterWait: boolean; updatedSame: boolean; labelsSame: boolean; labels: bigint }[]
    >`
      SELECT w.created_at > ${released}::timestamptz AS "afterWait",
             w.updated_at = w.created_at AS "updatedSame",
             bool_and(l.created_at = w.created_at) AS "labelsSame", count(l.*) AS labels
        FROM workspaces w JOIN workspace_status_labels l ON l.workspace_id = w.id
       WHERE w.organization_id = ${organization.id}::uuid
       GROUP BY w.id`;
    expect(stamps).toEqual({ afterWait: true, updatedSame: true, labelsSame: true, labels: 6n });
  });

  it('allows 10 creations per account in an hour, then answers 429', async () => {
    const { owner, organization } = await ownedOrganization();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await create(owner.token, organization.id)).status).toBe(201);
    }
    expectLimited(await create(owner.token, organization.id), 3600);
    expect(await storedWorkspaces(organization.id)).toHaveLength(10);
  });

  it('answers 400 for a malformed ID, 401 without a session and 403 for an unverified email', async () => {
    const { owner, organization } = await ownedOrganization();
    expectFields(await create(owner.token, 'not-an-id'), ['params.organizationId']);
    expectError(
      await api()
        .post(`/organizations/${organization.id}/workspaces`)
        .send({ name: uniqueWorkspaceName() }),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: unverified.userId,
      role: 'OWNER',
    });
    expectError(await create(unverified.token, organization.id), 'EMAIL_NOT_VERIFIED', 403);
    expect(await storedWorkspaces(organization.id)).toEqual([]);
  });
});

describe('GET /organizations/:organizationId/workspaces', () => {
  const list = (token: string, organizationId: string) =>
    as(token).get(`/organizations/${organizationId}/workspaces`);

  it('lists every workspace of the organization, pending ones included, to its owner', async () => {
    const { owner, organization } = await ownedOrganization();
    const pending = await createdWorkspace(owner.token, organization.id);
    const active = await workspaceIn(organization.id, owner.userId);
    const other = await ownedOrganization();
    await createdWorkspace(other.owner.token, other.organization.id);

    const page = expectPage(await list(owner.token, organization.id));
    expect(page).toMatchObject({ hasMore: false, nextCursor: null, limit: 50 });
    expect(page.items.map((item) => [item.id, item.status, item.membership])).toEqual(
      [
        [pending.id, 'PENDING_ACTIVATION', null],
        [active, 'ACTIVE', null],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    const item = page.items.find((entry) => entry.id === pending.id);
    expect({ ...item, labels: pending.labels }).toEqual(pending);
  });

  it("lists only the workspaces of a member's current episodes, a DEACTIVATED one with its status", async () => {
    const { owner, organization } = await ownedOrganization();
    await createdWorkspace(owner.token, organization.id);
    const unrelated = await workspaceIn(organization.id, owner.userId);
    const [joined, deactivated, ended] = [
      await workspaceIn(organization.id, owner.userId),
      await workspaceIn(organization.id, owner.userId),
      await workspaceIn(organization.id, owner.userId),
    ];
    const member = await actorIn(organization.id, 'member');
    const episode = (workspaceId: string, extra: object) =>
      insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: member.userId,
        organizationMembershipId: member.episodeId ?? undefined,
        ...extra,
      });
    await episode(joined, { role: 'OWNER', reviewerEligible: true });
    await episode(deactivated, { status: 'DEACTIVATED', deactivatedAt: new Date() });
    await episode(ended, { status: 'ENDED', endReason: 'REMOVED', endedAt: new Date() });

    const page = expectPage(await list(member.token, organization.id));
    expect(page.items.map((item) => [item.id, item.membership])).toEqual([
      [joined, { role: 'OWNER', status: 'ACTIVE', reviewerEligible: true }],
      [deactivated, { role: 'MEMBER', status: 'DEACTIVATED', reviewerEligible: false }],
    ]);
    expect(page.items.map((item) => item.id)).not.toContain(unrelated);
  });

  // Who may list: an active member of the organization; a DEACTIVATED episode is refused.
  const LIST: Record<ActorState, [number, 'NOT_FOUND' | 'FORBIDDEN' | 'OK']> = {
    none: [404, 'NOT_FOUND'],
    ended: [404, 'NOT_FOUND'],
    deactivated: [403, 'FORBIDDEN'],
    member: [200, 'OK'],
    owner: [200, 'OK'],
  };

  it.each(ACTOR_STATES)('answers a caller who is %s as the matrix says', async (state) => {
    const { owner, organization } = await ownedOrganization();
    const workspace = await createdWorkspace(owner.token, organization.id);
    const caller = await actorIn(organization.id, state);
    const response = await list(caller.token, organization.id);
    const [status, code] = LIST[state];
    if (code !== 'OK') {
      expectError(response, code, status);
      return;
    }
    // A member sees no pending workspace: it has no episodes yet (AC-04).
    expect(expectPage(response).items.map((item) => item.id)).toEqual(
      state === 'owner' ? [workspace.id] : [],
    );
  });

  it('pages in workspace ID order with a cursor, to the last page', async () => {
    const { owner, organization } = await ownedOrganization();
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push((await createdWorkspace(owner.token, organization.id)).id);
    }
    const path = `/organizations/${organization.id}/workspaces`;
    const pages = await walk(owner.token, path, 2);
    expect(pages).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)]);
  });

  it("pages a member's list from any workspace of the organization, never past its boundary", async () => {
    const { owner, organization } = await ownedOrganization();
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(await workspaceIn(organization.id, owner.userId));
    }
    const [first, hidden, third, fourth] = ids as [string, string, string, string];
    const member = await actorIn(organization.id, 'member');
    for (const workspaceId of [first, third, fourth]) {
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: member.userId,
        organizationMembershipId: member.episodeId ?? undefined,
      });
    }
    // The member also belongs to a workspace of another organization, created after these.
    const other = await ownedOrganization();
    const foreign = await workspaceIn(other.organization.id, other.owner.userId);
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: foreign,
      organizationId: other.organization.id,
      userId: member.userId,
    });

    const path = `/organizations/${organization.id}/workspaces`;
    expect(await walk(member.token, path, 1)).toEqual([[first], [third], [fourth]]);
    // A workspace the member cannot see is still a cursor of this list.
    const after = expectPage(
      await as(member.token).get(path).query({ limit: '1', cursor: hidden }),
    );
    expect(after.items.map((item) => item.id)).toEqual([third]);
    expectFields(await as(member.token).get(path).query({ cursor: foreign }), ['query.cursor']);
  });

  it('answers 400 for a limit above the maximum and a cursor that is malformed or not in the organization', async () => {
    const { owner, organization } = await ownedOrganization();
    const other = await ownedOrganization();
    const foreign = await createdWorkspace(other.owner.token, other.organization.id);
    const path = `/organizations/${organization.id}/workspaces`;
    expectFields(await as(owner.token).get(path).query({ limit: '101' }), ['query.limit']);
    expectFields(await as(owner.token).get(path).query({ cursor: 'abc' }), ['query.cursor']);
    expectFields(await as(owner.token).get(path).query({ cursor: foreign.id }), ['query.cursor']);
    expectFields(await as(owner.token).get(path).query({ cursor: uuidv7() }), ['query.cursor']);
  });

  it('answers 404 to the owner of another organization, 401 without a session and 403 for an unverified email', async () => {
    const { owner } = await ownedOrganization();
    const { organization } = await ownedOrganization();
    expectError(await list(owner.token, organization.id), 'NOT_FOUND', 404);
    expectFields(await list(owner.token, 'not-an-id'), ['params.organizationId']);
    expectError(
      await api().get(`/organizations/${organization.id}/workspaces`),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: unverified.userId,
      role: 'OWNER',
    });
    expectError(await list(unverified.token, organization.id), 'EMAIL_NOT_VERIFIED', 403);
  });
});

describe('GET /workspaces/:workspaceId', () => {
  const read = (token: string, workspaceId: string) => as(token).get(`/workspaces/${workspaceId}`);

  // Who may read (FR-10): an effective member, or an active Organization Owner without joining.
  // No episode that could reach the workspace answers 404; a DEACTIVATED one 403.
  const READ: Record<WorkspaceActorState, [number, 'NOT_FOUND' | 'FORBIDDEN' | 'OK']> = {
    none: [404, 'NOT_FOUND'],
    'organization member': [404, 'NOT_FOUND'],
    'deactivated organization member': [404, 'NOT_FOUND'],
    'ended in workspace': [404, 'NOT_FOUND'],
    'deactivated in workspace': [403, 'FORBIDDEN'],
    'deactivated in organization': [403, 'FORBIDDEN'],
    'workspace member': [200, 'OK'],
    'workspace owner': [200, 'OK'],
    'organization owner': [200, 'OK'],
    'other workspace owner': [404, 'NOT_FOUND'],
  };

  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const response = await read(caller.token, workspaceId);
      const [status, code] = READ[state];
      if (code !== 'OK') {
        expectError(response, code, status);
        return;
      }
      const workspace = expectWorkspace(response, 200);
      expect(workspace).toMatchObject({ id: workspaceId, organizationId: organization.id });
      expect(workspace.membership).toEqual(
        state === 'organization owner'
          ? null
          : {
              role: state === 'workspace owner' ? 'OWNER' : 'MEMBER',
              status: 'ACTIVE',
              reviewerEligible: false,
            },
      );
    },
  );

  it('returns the labels and the stored settings', async () => {
    const { owner, organization } = await ownedOrganization();
    const created = await createdWorkspace(owner.token, organization.id, {
      timezone: 'Asia/Jakarta',
    });
    await fixtureClient().query(
      `UPDATE workspace_status_labels SET display_name = 'Backlog'
        WHERE workspace_id = $1 AND status = 'TO_DO'`,
      [created.id],
    );
    await fixtureClient().query(
      'UPDATE workspaces SET review_required = true, first_card_created_at = now() WHERE id = $1',
      [created.id],
    );
    expect(expectWorkspace(await read(owner.token, created.id), 200)).toEqual({
      ...created,
      reviewRequired: true,
      reviewPolicyLocked: true,
      labels: { ...created.labels, TO_DO: 'Backlog' },
    });
  });

  it('lets only the Organization Owner read a pending workspace', async () => {
    const { owner, organization } = await ownedOrganization();
    const pending = await createdWorkspace(owner.token, organization.id);
    expect(expectWorkspace(await read(owner.token, pending.id), 200)).toEqual(pending);
    const member = await actorIn(organization.id, 'member');
    expectError(await read(member.token, pending.id), 'NOT_FOUND', 404);
  });

  it('lets an Organization Owner read whatever their own workspace episode is', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId: organization.id,
      userId: owner.userId,
      organizationMembershipId: organization.membership.id,
      status: 'DEACTIVATED',
      deactivatedAt: new Date(),
    });
    expect(expectWorkspace(await read(owner.token, workspaceId), 200).membership).toEqual({
      role: 'MEMBER',
      status: 'DEACTIVATED',
      reviewerEligible: false,
    });
  });

  it('answers 404 for an unknown workspace and for one of another organization', async () => {
    const { owner } = await ownedOrganization();
    const other = await ownedOrganization();
    const foreign = await createdWorkspace(other.owner.token, other.organization.id);
    expectError(await read(owner.token, foreign.id), 'NOT_FOUND', 404);
    expectError(await read(owner.token, uuidv7()), 'NOT_FOUND', 404);
  });

  it('answers an upper-case ID as the same ID', async () => {
    const { owner, organization } = await ownedOrganization();
    const created = await createdWorkspace(owner.token, organization.id);
    expect(expectWorkspace(await read(owner.token, created.id.toUpperCase()), 200).id).toBe(
      created.id,
    );
  });

  it('answers 400 for a malformed ID, 401 without a session and 403 for an unverified email', async () => {
    const { owner, organization } = await ownedOrganization();
    const created = await createdWorkspace(owner.token, organization.id);
    expectFields(await read(owner.token, 'not-an-id'), ['params.workspaceId']);
    expectError(await api().get(`/workspaces/${created.id}`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    await insertOrganizationMembership(fixtureClient(), {
      organizationId: organization.id,
      userId: unverified.userId,
      role: 'OWNER',
    });
    expectError(await read(unverified.token, created.id), 'EMAIL_NOT_VERIFIED', 403);
  });
});

describe('a workspace created through the API and one inserted as a fixture', () => {
  /** The whole row, so a column added later is compared too unless it is named here. */
  async function storedRow(workspaceId: string): Promise<Record<string, unknown>> {
    const { rows } = await fixtureClient().query('SELECT * FROM workspaces WHERE id = $1', [
      workspaceId,
    ]);
    return rows[0] as Record<string, unknown>;
  }

  async function labelCount(workspaceId: string): Promise<number> {
    const { rows } = await fixtureClient().query(
      'SELECT count(*)::int AS count FROM workspace_status_labels WHERE workspace_id = $1',
      [workspaceId],
    );
    return (rows[0] as { count: number }).count;
  }

  it('differ only in the ID, the name, the review policy, the timestamps and the six labels', async () => {
    const { owner, organization } = await ownedOrganization();
    const viaApi = await createdWorkspace(owner.token, organization.id);
    const fixture = await insertWorkspace(fixtureClient(), {
      organizationId: organization.id,
      createdByUserId: owner.userId,
    });

    const omit = ['id', 'name', 'review_required', 'created_at', 'updated_at'];
    const withoutOmitted = (row: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(row).filter(([column]) => !omit.includes(column)));
    const apiRow = await storedRow(viaApi.id);
    const fixtureRow = await storedRow(fixture);

    expect(withoutOmitted(apiRow)).toEqual(withoutOmitted(fixtureRow));
    expect(apiRow.status).toBe('PENDING_ACTIVATION');
    // The creator is an Organization Owner without the workspace role, so the policy is the
    // Workspace Owners' to switch on (FR-11): the API starts with review off, the fixture does not.
    expect([apiRow.review_required, fixtureRow.review_required]).toEqual([false, true]);
    expect([await labelCount(viaApi.id), await labelCount(fixture)]).toEqual([6, 0]);
  });
});

it('never logs an email address, a workspace name or description, a password, a token or a cookie', async () => {
  // At least one account and one log line of every kind before the check.
  await verifiedAccount();
  expectNoSecretLogged();
});
