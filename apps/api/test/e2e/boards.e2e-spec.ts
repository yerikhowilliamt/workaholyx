// The board routes through HTTP on real PostgreSQL: `POST` and `GET /workspaces/:workspaceId/boards`
// and `PATCH /boards/:boardId`. Only an effective Workspace Owner creates a board or changes its
// name and description, never an Organization Owner through organization ownership alone (FR-13,
// FR-41, AC-04, AC-36); every reader of the workspace lists its boards (FR-10). A write takes the
// organization row FOR SHARE, the workspace row FOR SHARE and, for an update, the board row
// FOR UPDATE, and reads the caller's authority under them (System Design §4.8.3). An ARCHIVED
// board is read-only; no metadata write moves `boardRevision`. Archive and restore have their own
// spec; here they only share the write limit.
import { boardSchema, errorEnvelopeSchema, paginatedEnvelopeSchema } from '@workaholyx/contracts';
import type { Client } from 'pg';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertBoard,
  insertOrganizationMembership,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  account,
  activeWorkspace,
  api,
  as,
  createdWorkspace,
  expectBoard,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  fixtureClient,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  openClient,
  ownedOrganization,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useTransactionHooks,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const pageOfBoards = paginatedEnvelopeSchema(boardSchema);

/** Every field of a board write's log line: IDs and an outcome, nothing a user typed. */
const LOG_FIELDS = [
  'boardId',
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

const create = (token: string, workspaceId: string, body: object) =>
  as(token).post(`/workspaces/${workspaceId}/boards`).send(body);

const update = (token: string, boardId: string, body: object) =>
  as(token).patch(`/boards/${boardId}`).send(body);

const list = (token: string, workspaceId: string, query: Record<string, string> = {}) =>
  as(token).get(`/workspaces/${workspaceId}/boards`).query(query);

/** The items and the cursor meta of a page, after checking the envelope against the contract. */
function expectPage(response: Response) {
  expect(response.status).toBe(200);
  const body = pageOfBoards.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return { items: body.data, ...body.meta };
}

/** The item IDs of every page of a list, following `nextCursor` until the last page. */
async function walk(token: string, workspaceId: string, limit: number): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | null = null;
  for (;;) {
    const query: Record<string, string> = { limit: String(limit) };
    if (cursor !== null) query.cursor = cursor;
    const page = expectPage(await list(token, workspaceId, query));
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

/** Every board row of the workspace, every column, timestamps with their microseconds. */
async function storedBoards(workspaceId: string): Promise<Record<string, unknown>[]> {
  const rows = await testDb().prisma.$queryRaw<{ row: Record<string, unknown> }[]>`
    SELECT to_jsonb(b) AS row FROM boards b WHERE b.workspace_id = ${workspaceId}::uuid
     ORDER BY b.id`;
  return rows.map(({ row }) => row);
}

/** One board row, every column. */
async function storedBoard(boardId: string): Promise<Record<string, unknown>> {
  const [found] = await testDb().prisma.$queryRaw<{ row: Record<string, unknown> }[]>`
    SELECT to_jsonb(b) AS row FROM boards b WHERE b.id = ${boardId}::uuid`;
  if (found === undefined) throw new Error('No such board.');
  return found.row;
}

/** One board row and its row version: a rewrite with equal values still changes `xmin`. */
async function storedVersion(boardId: string): Promise<{ row: unknown; xmin: string }> {
  const [found] = await testDb().prisma.$queryRaw<{ row: unknown; xmin: string }[]>`
    SELECT to_jsonb(b) AS row, b.xmin::text AS xmin FROM boards b WHERE b.id = ${boardId}::uuid`;
  if (found === undefined) throw new Error('No such board.');
  return found;
}

/** The backend process of a raw connection, as pg_blocking_pids names it. */
function holderPid(client: Client): number {
  return (client as unknown as { processID: number }).processID;
}

/**
 * The first backend found waiting on a lock `pid` holds, or null once `done()` is true. The
 * poll interval only paces the queries; the pg_stat_activity row is the evidence.
 */
async function backendBlockedBy(pid: number, done: () => boolean): Promise<number | null> {
  while (!done()) {
    const [blocked] = await testDb().prisma.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY (pg_blocking_pids(pid))`;
    if (blocked !== undefined) return blocked.pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

/** A fixture board of the workspace; ARCHIVED ones are archived by `userId`. */
function boardIn(
  workspaceId: string,
  userId: string,
  status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE',
  name: string = uniqueBoardName(),
): Promise<string> {
  return insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: userId,
    name,
    status,
    archivedAt: status === 'ARCHIVED' ? new Date() : null,
    archivedByUserId: status === 'ARCHIVED' ? userId : null,
  });
}

/** Deactivates the user's workspace episode, as a governance change would. */
const DEACTIVATE_IN_WORKSPACE = `UPDATE workspace_memberships
   SET status = 'DEACTIVATED', deactivated_at = now()
 WHERE workspace_id = $1 AND user_id = $2`;

// Who may list the boards (FR-10, FR-13): the readers of the workspace.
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

// Who may create a board or change its metadata (FR-13, FR-41, AC-04, AC-36): only an effective
// Workspace Owner. No episode that reaches the workspace answers 404; a DEACTIVATED episode, a
// MEMBER role or organization ownership alone 403.
const WRITE: Record<WorkspaceActorState, [number, 'NOT_FOUND' | 'FORBIDDEN' | 'OK']> = {
  ...READ,
  'workspace member': [403, 'FORBIDDEN'],
  'organization owner': [403, 'FORBIDDEN'],
};

interface WriteRoute {
  readonly event: 'board.create' | 'board.update';
  readonly status: 200 | 201;
  /** What the route addresses in the workspace: the workspace itself, or a new board of it. */
  readonly subject: (workspaceId: string, userId: string) => Promise<string>;
  /** A write that changes something stored when it succeeds. */
  readonly send: (token: string, subject: string) => Promise<Response>;
}

const WRITE_ROUTES: [string, WriteRoute][] = [
  [
    'POST /workspaces/:workspaceId/boards',
    {
      event: 'board.create',
      status: 201,
      subject: (workspaceId) => Promise.resolve(workspaceId),
      send: (token, workspaceId) =>
        create(token, workspaceId, { name: uniqueBoardName() }).then((response) => response),
    },
  ],
  [
    'PATCH /boards/:boardId',
    {
      event: 'board.update',
      status: 200,
      subject: (workspaceId, userId) => boardIn(workspaceId, userId),
      send: (token, boardId) =>
        update(token, boardId, { name: uniqueBoardName() }).then((response) => response),
    },
  ],
];

describe.each(WRITE_ROUTES)('%s', (_name, route) => {
  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const subject = await route.subject(workspaceId, owner.userId);
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const before = await storedBoards(workspaceId);
      const mark = logMark();
      const response = await route.send(caller.token, subject);
      const [status, code] = WRITE[state];
      const lines = logged(route.event, mark);
      expect(lines.map((line) => Object.keys(line).sort())).toEqual([
        // A refused creation has no board to name.
        route.event === 'board.create' && code !== 'OK'
          ? LOG_FIELDS.filter((field) => field !== 'boardId')
          : LOG_FIELDS,
      ]);
      if (code === 'OK') {
        const board = expectBoard(response, route.status);
        expect(await storedBoards(workspaceId)).not.toEqual(before);
        expect(lines[0]).toMatchObject({
          level: INFO,
          outcome: 'OK',
          userId: caller.userId,
          organizationId: organization.id,
          workspaceId,
          boardId: board.id,
        });
        return;
      }
      expectError(response, code, status);
      expect(await storedBoards(workspaceId)).toEqual(before);
      expect(lines[0]).toMatchObject({
        level: WARN,
        outcome: code,
        userId: caller.userId,
        organizationId: organization.id,
        workspaceId,
      });
    },
  );

  it('lets an Organization Owner write only through an effective OWNER episode of the workspace', async () => {
    const { owner, organization } = await ownedOrganization();
    const cases: [string, 'OWNER' | 'MEMBER', 'ACTIVE' | 'DEACTIVATED'][] = [];
    for (const [role, status] of [
      ['OWNER', 'ACTIVE'],
      ['MEMBER', 'ACTIVE'],
      ['OWNER', 'DEACTIVATED'],
    ] as const) {
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: owner.userId,
        organizationMembershipId: organization.membership.id,
        role,
        status,
        deactivatedAt: status === 'DEACTIVATED' ? new Date() : null,
      });
      cases.push([workspaceId, role, status]);
    }
    for (const [workspaceId, role, status] of cases) {
      const subject = await route.subject(workspaceId, owner.userId);
      const before = await storedBoards(workspaceId);
      const response = await route.send(owner.token, subject);
      if (role === 'OWNER' && status === 'ACTIVE') {
        expectBoard(response, route.status);
      } else {
        expectError(response, 'FORBIDDEN', 403);
        expect(await storedBoards(workspaceId)).toEqual(before);
      }
    }
  });

  it('answers 403 to the Organization Owner of a pending workspace and 404 to its members', async () => {
    const { owner, organization } = await ownedOrganization();
    const pending = await createdWorkspace(owner.token, organization.id);
    const subject = await route.subject(pending.id, owner.userId);
    const member = await workspaceActorIn(pending.id, organization.id, 'organization member');
    const before = await storedBoards(pending.id);
    expectError(await route.send(owner.token, subject), 'FORBIDDEN', 403);
    expectError(await route.send(member.token, subject), 'NOT_FOUND', 404);
    expect(await storedBoards(pending.id)).toEqual(before);
  });

  it('takes the organization and the workspace row FOR SHARE, and the board row only once authorized', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const subject = await route.subject(workspaceId, owner.userId);
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === route.event) locks.push(event);
      },
    });
    expect((await route.send(owner.token, subject)).status).toBe(route.status);
    expectError(await route.send(member.token, subject), 'FORBIDDEN', 403);
    const chain = [
      { level: 'organization', table: 'organizations', ids: [organizationId], mode: 'SHARE' },
      { level: 'workspace', table: 'workspaces', ids: [workspaceId], mode: 'SHARE' },
    ];
    const board =
      route.event === 'board.update'
        ? [{ level: 'board', table: 'boards', ids: [subject], mode: 'UPDATE' }]
        : [];
    expect(locks.map(({ level, table, ids, mode }) => ({ level, table, ids, mode }))).toEqual([
      ...chain,
      ...board,
      ...chain,
    ]);
  });

  it('reads the authority under the lock: waits for a deactivation, then answers 403', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const subject = await route.subject(workspaceId, owner.userId);
    const before = await storedBoards(workspaceId);
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      await holder.query(DEACTIVATE_IN_WORKSPACE, [workspaceId, owner.userId]);
      // supertest sends a request only once it is awaited or then'd.
      const write = route.send(owner.token, subject);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.waitEventType).toBe('Lock');
      await holder.query('COMMIT');
      expectError(await write, 'FORBIDDEN', 403);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await storedBoards(workspaceId)).toEqual(before);
  });

  it('stamps the board with a time read after the lock it waited for', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const subject = await route.subject(workspaceId, owner.userId);
    const holder = await openClient();
    let released: string | undefined;
    let boardId: string;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      const write = route.send(owner.token, subject);
      await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      const { rows } = await holder.query<{ at: string }>('SELECT clock_timestamp()::text AS at');
      released = rows[0]?.at;
      await holder.query('COMMIT');
      boardId = expectBoard(await write, route.status).id;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    // Compared in the database, so the microseconds a JavaScript Date drops still count.
    const [stamp] = await testDb().prisma.$queryRaw<{ afterWait: boolean }[]>`
      SELECT updated_at > ${released}::timestamptz AS "afterWait"
        FROM boards WHERE id = ${boardId}::uuid`;
    expect(stamp).toEqual({ afterWait: true });
  });

  it('writes only its own board', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const subject = await route.subject(workspaceId, owner.userId);
    const sibling = await boardIn(workspaceId, owner.userId);
    const otherWorkspace = await workspaceIn(organizationId, owner.userId);
    await boardIn(otherWorkspace, owner.userId);
    const before = [await storedBoard(sibling), await storedBoards(otherWorkspace)];
    const board = expectBoard(await route.send(owner.token, subject), route.status);
    expect(board.id).not.toBe(sibling);
    expect([await storedBoard(sibling), await storedBoards(otherWorkspace)]).toEqual(before);
  });
});

describe('GET /workspaces/:workspaceId/boards', () => {
  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const boardId = await boardIn(workspaceId, owner.userId);
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const response = await list(caller.token, workspaceId);
      const [status, code] = READ[state];
      if (code === 'OK') {
        expect(expectPage(response).items.map((item) => item.id)).toEqual([boardId]);
        return;
      }
      expectError(response, code, status);
    },
  );

  it('lets the Organization Owner read the boards of a pending workspace, and nobody else', async () => {
    const { owner, organization } = await ownedOrganization();
    const pending = await createdWorkspace(owner.token, organization.id);
    const member = await workspaceActorIn(pending.id, organization.id, 'organization member');
    expect(expectPage(await list(owner.token, pending.id))).toMatchObject({
      items: [],
      hasMore: false,
      nextCursor: null,
      limit: 50,
    });
    expectError(await list(member.token, pending.id), 'NOT_FOUND', 404);
  });

  it('lets an Organization Owner read through the grant, whatever their own workspace episode is', async () => {
    const { owner, organization } = await ownedOrganization();
    for (const [role, status] of [
      ['OWNER', 'ACTIVE'],
      ['MEMBER', 'ACTIVE'],
      ['OWNER', 'DEACTIVATED'],
    ] as const) {
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const boardId = await boardIn(workspaceId, owner.userId);
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId,
        organizationId: organization.id,
        userId: owner.userId,
        organizationMembershipId: organization.membership.id,
        role,
        status,
        deactivatedAt: status === 'DEACTIVATED' ? new Date() : null,
      });
      expect(expectPage(await list(owner.token, workspaceId)).items.map((item) => item.id)).toEqual(
        [boardId],
      );
    }
  });

  // A read takes no lock (System Design §4.8.3). The answer races a check of pg_stat_activity,
  // so a read that waits on a held row fails at once, and the holder is always rolled back.
  it('lists while the organization, workspace and board rows are locked FOR UPDATE', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const holder = await openClient();
    let answered = false;
    let request: Promise<Response> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      await holder.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      await holder.query('SELECT id FROM boards WHERE id = $1 FOR UPDATE', [boardId]);
      request = list(owner.token, workspaceId).then((response) => {
        answered = true;
        return response;
      });
      expect(await backendBlockedBy(holderPid(holder), () => answered)).toBeNull();
      expect(expectPage(await request).items.map((item) => item.id)).toEqual([boardId]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      // A request that waited is released by the rollback; let it finish inside this test.
      await request?.catch(() => undefined);
    }
  });

  it('pages in board ID order with a cursor, both statuses with their status, to the last page', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    // Names in reverse order, so an order by name would differ from the order by ID.
    const ids: string[] = [];
    for (const [index, status] of (
      ['ACTIVE', 'ARCHIVED', 'ACTIVE', 'ARCHIVED', 'ACTIVE'] as const
    ).entries()) {
      ids.push(
        await boardIn(
          workspaceId,
          owner.userId,
          status,
          recordSecret(`${String(9 - index)} ${uuidv7()}`),
        ),
      );
    }
    // Creation times run against the ID order, so an order by creation time would differ too.
    for (const [index, id] of ids.entries()) {
      await fixtureClient().query(
        `UPDATE boards SET created_at = '2026-01-01T00:00:00Z'::timestamptz - $2 * interval '1 hour'
          WHERE id = $1`,
        [id, index],
      );
    }
    // Boards of another workspace of the organization, created in between, never show.
    await boardIn(await workspaceIn(organizationId, owner.userId), owner.userId);
    expect(await walk(owner.token, workspaceId, 2)).toEqual([
      ids.slice(0, 2),
      ids.slice(2, 4),
      ids.slice(4),
    ]);
    const page = expectPage(await list(owner.token, workspaceId));
    expect(page.items.map((item) => [item.id, item.status])).toEqual([
      [ids[0], 'ACTIVE'],
      [ids[1], 'ARCHIVED'],
      [ids[2], 'ACTIVE'],
      [ids[3], 'ARCHIVED'],
      [ids[4], 'ACTIVE'],
    ]);
    const archived = page.items[1];
    expect(archived?.archivedAt).not.toBeNull();
    expect(page.items[0]?.archivedAt).toBeNull();
  });

  it('answers 400 for a limit above the maximum and a cursor that is malformed or not of the workspace', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const sibling = await boardIn(await workspaceIn(organizationId, owner.userId), owner.userId);
    expectFields(await list(owner.token, workspaceId, { limit: '101' }), ['query.limit']);
    expectFields(await list(owner.token, workspaceId, { cursor: 'abc' }), ['query.cursor']);
    expectFields(await list(owner.token, workspaceId, { cursor: sibling }), ['query.cursor']);
    expectFields(await list(owner.token, workspaceId, { cursor: uuidv7() }), ['query.cursor']);
  });

  it('answers 404 for an unknown workspace and one of another organization, 400 for a malformed ID, 401 without a session and 403 for an unverified email', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const other = await ownedWorkspace();
    expectError(await list(owner.token, other.workspaceId), 'NOT_FOUND', 404);
    expectError(await list(owner.token, uuidv7()), 'NOT_FOUND', 404);
    expectFields(await list(owner.token, 'not-an-id'), ['params.workspaceId']);
    expectError(await api().get(`/workspaces/${workspaceId}/boards`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    const episodeId = await insertOrganizationMembership(fixtureClient(), {
      organizationId,
      userId: unverified.userId,
    });
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId,
      userId: unverified.userId,
      organizationMembershipId: episodeId,
    });
    expectError(await list(unverified.token, workspaceId), 'EMAIL_NOT_VERIFIED', 403);
  });
});

describe('POST /workspaces/:workspaceId/boards', () => {
  it('commits one ACTIVE board at revision 0, created by the caller, and answers it as the list does', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const name = uniqueBoardName();
    const board = expectBoard(
      await create(owner.token, workspaceId, { name: `  ${name}  `, description: ' \n ' }),
      201,
    );
    expect(board).toEqual({
      id: board.id,
      workspaceId,
      name,
      description: null,
      status: 'ACTIVE',
      archivedAt: null,
      boardRevision: 0,
    });
    const rows = await storedBoards(workspaceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: board.id,
      workspace_id: workspaceId,
      name,
      description: null,
      status: 'ACTIVE',
      archived_at: null,
      archived_by_user_id: null,
      board_revision: 0,
      created_by_user_id: owner.userId,
    });
    expect(rows[0]?.created_at).toBe(rows[0]?.updated_at);
    expect(expectPage(await list(owner.token, workspaceId)).items).toEqual([board]);
  });

  it('stores a description', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const description = recordSecret(`Description ${uuidv7()}`);
    const board = expectBoard(
      await create(owner.token, workspaceId, { name: uniqueBoardName(), description }),
      201,
    );
    expect(board.description).toBe(description);
    expect(await storedBoard(board.id)).toMatchObject({ description });
  });

  it('answers 404 for an unknown workspace and one of another organization, writing nothing', async () => {
    const { owner } = await ownedWorkspace();
    const other = await ownedWorkspace();
    const mark = logMark();
    expectError(await create(owner.token, other.workspaceId, { name: 'B' }), 'NOT_FOUND', 404);
    expectError(await create(owner.token, uuidv7(), { name: 'B' }), 'NOT_FOUND', 404);
    expect(await storedBoards(other.workspaceId)).toEqual([]);
    const lines = logged('board.create', mark);
    expect(lines.map((line) => [line.level, line.outcome])).toEqual([
      [WARN, 'NOT_FOUND'],
      [WARN, 'NOT_FOUND'],
    ]);
    // A known workspace names its organization; an unknown one cannot.
    const withoutBoard = LOG_FIELDS.filter((field) => field !== 'boardId');
    expect(lines.map((line) => Object.keys(line).sort())).toEqual([
      withoutBoard,
      withoutBoard.filter((field) => field !== 'organizationId'),
    ]);
  });

  it('answers 400 with the field paths and writes nothing for an invalid body or ID, 401 without a session and 403 for an unverified email', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    expectFields(await create(owner.token, workspaceId, {}), ['body.name']);
    expectFields(await create(owner.token, workspaceId, { name: '   ' }), ['body.name']);
    expectFields(await create(owner.token, workspaceId, { name: 'x'.repeat(101) }), ['body.name']);
    expectFields(
      await create(owner.token, workspaceId, { name: 'B', description: 'x'.repeat(1001) }),
      ['body.description'],
    );
    expectFields(await create(owner.token, workspaceId, { name: 'B', status: 'ARCHIVED' }), [
      'body.status',
    ]);
    expectFields(await create(owner.token, 'not-an-id', { name: 'B' }), ['params.workspaceId']);
    expectError(
      await api().post(`/workspaces/${workspaceId}/boards`).send({ name: 'B' }),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    const episodeId = await insertOrganizationMembership(fixtureClient(), {
      organizationId,
      userId: unverified.userId,
    });
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId,
      userId: unverified.userId,
      organizationMembershipId: episodeId,
      role: 'OWNER',
    });
    expectError(
      await create(unverified.token, workspaceId, { name: 'B' }),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expect(await storedBoards(workspaceId)).toEqual([]);
  });
});

describe('PATCH /boards/:boardId', () => {
  it('changes only the name, then only the description, and answers the board as the list does', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const before = await storedBoard(boardId);
    const name = uniqueBoardName();
    const renamed = expectBoard(await update(owner.token, boardId, { name: ` ${name} ` }), 200);
    expect(renamed).toMatchObject({ id: boardId, name, description: null, status: 'ACTIVE' });
    const afterName = await storedBoard(boardId);
    expect({ ...afterName, name: before.name, updated_at: before.updated_at }).toEqual(before);
    expect(afterName.updated_at).not.toBe(before.updated_at);

    const description = recordSecret(`Description ${uuidv7()}`);
    const described = expectBoard(await update(owner.token, boardId, { description }), 200);
    expect(described).toMatchObject({ name, description });
    const afterDescription = await storedBoard(boardId);
    expect({
      ...afterDescription,
      description: null,
      updated_at: afterName.updated_at,
    }).toEqual(afterName);
    expect(expectPage(await list(owner.token, workspaceId)).items).toEqual([described]);
  });

  it('clears the description with null and with blank text', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    for (const cleared of [null, '  ']) {
      const boardId = await boardIn(workspaceId, owner.userId);
      await update(owner.token, boardId, { description: recordSecret(`D ${uuidv7()}`) });
      const board = expectBoard(await update(owner.token, boardId, { description: cleared }), 200);
      expect(board.description).toBeNull();
      expect(await storedBoard(boardId)).toMatchObject({ description: null });
    }
  });

  // Every form a request that changes nothing can take: one field or both, the stored text with
  // the spaces the schema trims, and null or blank text for a description that is already null.
  it.each([
    ['the stored name alone', false, (name: string) => ({ name })],
    ['the stored name with surrounding spaces', false, (name: string) => ({ name: `  ${name}  ` })],
    [
      'the stored name and a null description',
      false,
      (name: string) => ({ name, description: null }),
    ],
    ['a null description over a null one', false, () => ({ description: null })],
    ['blank text over a null description', false, () => ({ description: '  ' })],
    [
      'the stored description alone',
      true,
      (_name: string, description: string) => ({ description }),
    ],
  ] as const)(
    'writes nothing, updated_at and row version included, for %s',
    async (_case, described, body) => {
      const { workspaceId, owner } = await ownedWorkspace();
      const name = uniqueBoardName();
      const description = recordSecret(`Description ${uuidv7()}`);
      const boardId = await boardIn(workspaceId, owner.userId, 'ACTIVE', name);
      // Moved into the past, so a rewrite in the same millisecond would still show.
      await fixtureClient().query(
        `UPDATE boards SET description = $2, updated_at = updated_at - interval '1 hour'
          WHERE id = $1`,
        [boardId, described ? description : null],
      );
      const before = await storedVersion(boardId);
      expectBoard(await update(owner.token, boardId, body(name, description)), 200);
      expect(await storedVersion(boardId)).toEqual(before);
    },
  );

  it('stores a name that differs only in letter case', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const name = uniqueBoardName();
    const boardId = await boardIn(workspaceId, owner.userId, 'ACTIVE', name);
    const upper = name.toUpperCase();
    expect(expectBoard(await update(owner.token, boardId, { name: upper }), 200).name).toBe(upper);
    expect(await storedBoard(boardId)).toMatchObject({ name: upper });
  });

  it('reads the board under its row lock: an archive committed while the update waits answers 409', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const holder = await openClient();
    let archived: unknown;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM boards WHERE id = $1 FOR UPDATE', [boardId]);
      await holder.query(
        `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
          WHERE id = $1`,
        [boardId, owner.userId],
      );
      archived = (
        await holder.query<{ row: unknown }>(
          'SELECT to_jsonb(b) AS row FROM boards b WHERE id = $1',
          [boardId],
        )
      ).rows[0]?.row;
      const write = update(owner.token, boardId, { name: uniqueBoardName() }).then(
        (response) => response,
      );
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([holderPid(holder)]);
      await holder.query('COMMIT');
      expectError(await write, 'BOARD_ARCHIVED', 409);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await storedBoard(boardId)).toEqual(archived);
  });

  it('reads the board under its row lock: keeps a name committed while the update waits, and stamps after it', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const name = uniqueBoardName();
    const description = recordSecret(`Description ${uuidv7()}`);
    const holder = await openClient();
    let released: string | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM boards WHERE id = $1 FOR UPDATE', [boardId]);
      await holder.query('UPDATE boards SET name = $2 WHERE id = $1', [boardId, name]);
      const write = update(owner.token, boardId, { description }).then((response) => response);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([holderPid(holder)]);
      released = (await holder.query<{ at: string }>('SELECT clock_timestamp()::text AS at'))
        .rows[0]?.at;
      await holder.query('COMMIT');
      expect(expectBoard(await write, 200)).toMatchObject({ name, description });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await storedBoard(boardId)).toMatchObject({ name, description });
    // Compared in the database, so the microseconds a JavaScript Date drops still count.
    const [stamp] = await testDb().prisma.$queryRaw<{ afterWait: boolean }[]>`
      SELECT updated_at > ${released}::timestamptz AS "afterWait"
        FROM boards WHERE id = ${boardId}::uuid`;
    expect(stamp).toEqual({ afterWait: true });
  });

  it('moves no board revision', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    await fixtureClient().query('UPDATE boards SET board_revision = 7 WHERE id = $1', [boardId]);
    const board = expectBoard(await update(owner.token, boardId, { name: uniqueBoardName() }), 200);
    expect(board.boardRevision).toBe(7);
    expect(await storedBoard(boardId)).toMatchObject({ board_revision: 7 });
  });

  it('answers 409 BOARD_ARCHIVED for an archived board and leaves it unchanged', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId, 'ARCHIVED');
    const before = await storedBoard(boardId);
    const mark = logMark();
    for (const body of [{ name: uniqueBoardName() }, { description: null }]) {
      const response = await update(owner.token, boardId, body);
      expectError(response, 'BOARD_ARCHIVED', 409);
      expect(errorEnvelopeSchema.parse(response.body).errors[0]?.message).toBe('Board archived');
    }
    expect(await storedBoard(boardId)).toEqual(before);
    expect(logged('board.update', mark)).toEqual([
      expect.objectContaining({
        level: WARN,
        outcome: 'BOARD_ARCHIVED',
        userId: owner.userId,
        organizationId,
        workspaceId,
        boardId,
      }),
      expect.objectContaining({ outcome: 'BOARD_ARCHIVED' }),
    ]);
  });

  // Authority is decided before the board's state, so a caller without it never learns that
  // the board is archived from a 409.
  it.each(['none', 'organization member', 'workspace member', 'organization owner'] as const)(
    'answers a caller who is %s as the matrix says, not 409, for an archived board',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const boardId = await boardIn(workspaceId, owner.userId, 'ARCHIVED');
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const before = await storedBoard(boardId);
      const [status, code] = WRITE[state];
      expectError(
        await update(caller.token, boardId, { name: 'B' }),
        code as 'NOT_FOUND' | 'FORBIDDEN',
        status,
      );
      expect(await storedBoard(boardId)).toEqual(before);
    },
  );

  it('answers 404 for an unknown board and for boards of another workspace or organization, writing nothing', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    // Another workspace of the same organization, where the caller holds no episode.
    const sibling = await boardIn(await workspaceIn(organizationId, owner.userId), owner.userId);
    const other = await ownedWorkspace();
    const foreign = await boardIn(other.workspaceId, other.owner.userId);
    const before = [await storedBoard(sibling), await storedBoard(foreign)];
    const mark = logMark();
    expectError(await update(owner.token, sibling, { name: 'B' }), 'NOT_FOUND', 404);
    expectError(await update(owner.token, foreign, { name: 'B' }), 'NOT_FOUND', 404);
    expectError(await update(owner.token, uuidv7(), { name: 'B' }), 'NOT_FOUND', 404);
    expect([await storedBoard(sibling), await storedBoard(foreign)]).toEqual(before);
    expect(await storedBoards(workspaceId)).toEqual([]);
    const lines = logged('board.update', mark);
    expect(lines.map((line) => [line.level, line.outcome, line.boardId])).toEqual([
      [WARN, 'NOT_FOUND', sibling],
      [WARN, 'NOT_FOUND', foreign],
      [WARN, 'NOT_FOUND', expect.any(String)],
    ]);
    // A known board names its workspace and organization; an unknown one cannot.
    expect(lines.map((line) => Object.keys(line).sort())).toEqual([
      LOG_FIELDS,
      LOG_FIELDS,
      LOG_FIELDS.filter((field) => field !== 'organizationId' && field !== 'workspaceId'),
    ]);
  });

  it('answers 400 with the field paths and writes nothing for an invalid body or ID, 401 without a session and 403 for an unverified email', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const before = await storedBoard(boardId);
    expectFields(await update(owner.token, boardId, {}), ['body']);
    expectFields(await update(owner.token, boardId, { name: ' ' }), ['body.name']);
    expectFields(await update(owner.token, boardId, { name: null }), ['body.name']);
    expectFields(await update(owner.token, boardId, { name: 'x'.repeat(101) }), ['body.name']);
    expectFields(await update(owner.token, boardId, { name: 'B', workspaceId }), [
      'body.workspaceId',
    ]);
    expectFields(await update(owner.token, 'not-an-id', { name: 'B' }), ['params.boardId']);
    expectError(
      await api().patch(`/boards/${boardId}`).send({ name: 'B' }),
      'UNAUTHENTICATED',
      401,
    );
    const unverified = await account();
    const episodeId = await insertOrganizationMembership(fixtureClient(), {
      organizationId,
      userId: unverified.userId,
    });
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId,
      organizationId,
      userId: unverified.userId,
      organizationMembershipId: episodeId,
      role: 'OWNER',
    });
    expectError(await update(unverified.token, boardId, { name: 'B' }), 'EMAIL_NOT_VERIFIED', 403);
    expect(await storedBoard(boardId)).toEqual(before);
  });
});

it('bootstraps through the API: the creator reads the boards and writes none, the first owner writes (V-01)', async () => {
  const { owner, workspace, workspaceOwner } = await activeWorkspace();
  expectError(await create(owner.token, workspace.id, { name: 'B' }), 'FORBIDDEN', 403);
  const board = expectBoard(
    await create(workspaceOwner.token, workspace.id, { name: uniqueBoardName() }),
    201,
  );
  expect(expectPage(await list(owner.token, workspace.id)).items).toEqual([board]);
  expectError(await update(owner.token, board.id, { name: 'B' }), 'FORBIDDEN', 403);
  expect(await storedBoard(board.id)).toMatchObject({ name: board.name });
});

it('shares the 120 workspace writes per account and hour with the settings routes, then answers 429', async () => {
  const { workspaceId, owner } = await ownedWorkspace();
  const boardId = await boardIn(workspaceId, owner.userId);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    expect(
      (
        await as(owner.token)
          .patch(`/workspaces/${workspaceId}`)
          .send({ name: `W${String(attempt)}` })
      ).status,
    ).toBe(200);
  }
  for (let attempt = 0; attempt < 30; attempt += 1) {
    expectBoard(await create(owner.token, workspaceId, { name: `B${String(attempt)}` }), 201);
    expectBoard(await update(owner.token, boardId, { name: `U${String(attempt)}` }), 200);
  }
  const before = await storedBoards(workspaceId);
  expectLimited(await create(owner.token, workspaceId, { name: 'One too many' }), 3600);
  expectLimited(await update(owner.token, boardId, { name: 'One too many' }), 3600);
  expectLimited(
    await as(owner.token).patch(`/workspaces/${workspaceId}`).send({ name: 'One too many' }),
    3600,
  );
  // Archive and restore draw on the same count (B10.11).
  expectLimited(await as(owner.token).post(`/boards/${boardId}/archive`), 3600);
  expectLimited(await as(owner.token).post(`/boards/${boardId}/restore`), 3600);
  expect(await storedBoards(workspaceId)).toEqual(before);
  // Reads have no limit.
  expect(expectPage(await list(owner.token, workspaceId, { limit: '100' })).items).toHaveLength(31);
});

it('never logs a board name or description, an email address, a token or a cookie', async () => {
  const { workspaceId, owner } = await ownedWorkspace();
  const board = expectBoard(
    await create(owner.token, workspaceId, {
      name: uniqueBoardName(),
      description: recordSecret(`Description ${uuidv7()}`),
    }),
    201,
  );
  await update(owner.token, board.id, { name: uniqueBoardName() });
  await update(owner.token, board.id, { description: recordSecret(`Description ${uuidv7()}`) });
  expectNoSecretLogged();
});
