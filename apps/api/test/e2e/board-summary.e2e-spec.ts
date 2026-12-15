// The board summary and the personal sort preference through HTTP on real PostgreSQL:
// `GET /boards/:boardId` and `PUT /boards/:boardId/preference`. Every reader of the board's
// workspace reads the summary and sets their own sort mode (FR-10, FR-13, FR-39), an Organization
// Owner without a workspace episode included (AC-36). The summary has one column per status of
// the review policy, in workflow order, each with its label and its cards in the shared order;
// it takes no lock and writes nothing. The preference takes the organization row FOR SHARE only
// (System Design §4.8.3) and never changes the shared order or the board revision (V-12, AC-34).
import {
  type BoardSummary,
  boardPreferenceSchema,
  boardSummarySchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Client } from 'pg';
import type { Response } from 'supertest';
import type { LockEvent } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  insertBoard,
  insertCard,
  insertCardChange,
  insertOrganizationMembership,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  account,
  api,
  as,
  cookie,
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
  type WorkspaceActor,
  type WorkspaceActorState,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const summaryEnvelope = successEnvelopeSchema(boardSummarySchema);
const preferenceEnvelope = successEnvelopeSchema(boardPreferenceSchema);

/** Every field of a preference log line: IDs and an outcome, nothing a user typed. */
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

const read = (token: string, boardId: string) => as(token).get(`/boards/${boardId}`);

// The shared `as` helper has no PUT; the session cookie is set the same way.
const prefer = (token: string, boardId: string, body: object) =>
  api().put(`/boards/${boardId}/preference`).set('Cookie', cookie(token)).send(body);

function expectSummary(response: Response): BoardSummary {
  expect(response.status).toBe(200);
  const body = summaryEnvelope.parse(response.body);
  expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return body.data;
}

function expectPreference(response: Response, sortMode: 'MANUAL' | 'AUTOMATIC'): void {
  expect(response.status).toBe(200);
  expect(preferenceEnvelope.parse(response.body)).toEqual({
    data: { sortMode },
    errors: null,
    code: 'OK',
    status: 200,
  });
}

/** The card IDs of every column, keyed by status. */
const cardsByColumn = (summary: BoardSummary): Record<string, string[]> =>
  Object.fromEntries(
    summary.columns.map((column) => [column.status, column.cards.map((card) => card.id)]),
  );

/** A fixture board of the workspace; an ARCHIVED one is archived by `userId`. */
function boardIn(
  workspaceId: string,
  userId: string,
  status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE',
): Promise<string> {
  return insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: userId,
    name: uniqueBoardName(),
    status,
    archivedAt: status === 'ARCHIVED' ? new Date() : null,
    archivedByUserId: status === 'ARCHIVED' ? userId : null,
  });
}

interface CardSetup {
  status?: 'TO_DO' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'IN_REVIEW';
  columnPosition?: number;
  priority?: 'HIGH' | 'NORMAL' | 'LOW';
  dueAt?: string | null;
  reviewerUserId?: string | null;
  assigneeUserId?: string;
}

const creators = new Map<string, WorkspaceActor>();

/**
 * A To Do card created through `POST /boards/:boardId/cards` by a Workspace Owner of the board's
 * workspace, an eligible reviewer who is assignee and, where review is required, reviewer.
 */
async function createdCardIn(boardId: string, setup: CardSetup): Promise<string> {
  const [scope] = await testDb().prisma.$queryRaw<
    { workspaceId: string; organizationId: string; reviewRequired: boolean }[]
  >`
    SELECT w.id AS "workspaceId", w.organization_id AS "organizationId",
           w.review_required AS "reviewRequired"
      FROM boards b JOIN workspaces w ON w.id = b.workspace_id WHERE b.id = ${boardId}::uuid`;
  if (scope === undefined) throw new Error('The board has no workspace.');
  let creator = creators.get(scope.workspaceId);
  if (creator === undefined) {
    creator = await workspaceActorIn(scope.workspaceId, scope.organizationId, 'workspace owner');
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [creator.workspaceEpisodeId],
    );
    creators.set(scope.workspaceId, creator);
  }
  const response = await as(creator.token)
    .post(`/boards/${boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: creator.userId,
      reviewerUserId: scope.reviewRequired ? creator.userId : undefined,
      priority: setup.priority,
      dueAt: setup.dueAt ?? undefined,
    });
  expect(response.status).toBe(200);
  return (response.body as { data: { cardId: string } }).data.cardId;
}

/**
 * A card of the board: a plain To Do card through the command; a card in another status, at a
 * chosen position or with chosen users as a fixture, since no command reaches those yet.
 * Priority and due time of a fixture are set with an UPDATE (fixtures stay as they are).
 */
async function cardIn(boardId: string, setup: CardSetup = {}): Promise<string> {
  const { status, columnPosition, assigneeUserId, reviewerUserId } = setup;
  if ([status, columnPosition, assigneeUserId, reviewerUserId].every((v) => v === undefined)) {
    return createdCardIn(boardId, setup);
  }
  const { cardId } = await insertCard(fixtureClient(), {
    boardId,
    title: recordSecret(`Card ${uuidv7()}`),
    status: setup.status,
    columnPosition: setup.columnPosition,
    reviewerUserId: setup.reviewerUserId,
    assigneeUserId: setup.assigneeUserId,
  });
  await fixtureClient().query('UPDATE cards SET priority = $2, due_at = $3 WHERE id = $1', [
    cardId,
    setup.priority ?? 'NORMAL',
    setup.dueAt ?? null,
  ]);
  return cardId;
}

/** A CANCELLED card: the card and its outcome change commit together (ERD §5.2). */
async function cancelledCardIn(boardId: string, workspaceId: string, userId: string) {
  const cardId = uuidv7();
  const outcomeId = uuidv7();
  const client = await openClient();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO cards (id, board_id, workspace_id, title, status, column_position,
         assignee_user_id, created_by_user_id, outcome_change_id, updated_at)
       VALUES ($1, $2, $3, $4, 'CANCELLED', 1, $5, $5, $6, now())`,
      [cardId, boardId, workspaceId, recordSecret(`Card ${uuidv7()}`), userId, outcomeId],
    );
    await insertCardChange(client, { cardId, sequence: 1, actorUserId: userId });
    await insertCardChange(client, {
      id: outcomeId,
      cardId,
      sequence: 2,
      changeType: 'CANCELLED',
      actorUserId: userId,
      fromStatus: 'TO_DO',
      toStatus: 'CANCELLED',
      reason: 'Fixture reason',
    });
    await client.query('COMMIT');
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
  return cardId;
}

/** Every row the summary or the preference could touch, with its row version. */
async function storedState(boardId: string): Promise<unknown[]> {
  return testDb().prisma.$queryRaw<unknown[]>`
    SELECT 'board' AS kind, to_jsonb(b) AS row, b.xmin::text AS xmin FROM boards b
     WHERE b.id = ${boardId}::uuid
    UNION ALL
    SELECT 'card', to_jsonb(c), c.xmin::text FROM cards c WHERE c.board_id = ${boardId}::uuid
    UNION ALL
    SELECT 'preference', to_jsonb(p), p.xmin::text FROM user_board_preferences p
     WHERE p.board_id = ${boardId}::uuid
    ORDER BY 1, 2`;
}

/** The stored sort modes of the board, by user. */
async function preferencesOf(boardId: string): Promise<Record<string, string>> {
  const rows = await testDb().prisma.$queryRaw<{ userId: string; sortMode: string }[]>`
    SELECT user_id AS "userId", sort_mode::text AS "sortMode" FROM user_board_preferences
     WHERE board_id = ${boardId}::uuid`;
  return Object.fromEntries(rows.map((row) => [row.userId, row.sortMode]));
}

/** The backend process of a raw connection, as pg_blocking_pids names it. */
function holderPid(client: Client): number {
  return (client as unknown as { processID: number }).processID;
}

/** The first backend found waiting on a lock `pid` holds, or null once `done()` is true. */
async function backendBlockedBy(pid: number, done: () => boolean): Promise<number | null> {
  while (!done()) {
    const [blocked] = await testDb().prisma.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY (pg_blocking_pids(pid))`;
    if (blocked !== undefined) return blocked.pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

// Who may read a board summary and set their own sort mode (FR-10, FR-13, FR-39): every reader
// of the workspace. No episode that reaches the workspace answers 404; a DEACTIVATED one 403.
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

describe('GET /boards/:boardId', () => {
  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says, and writes nothing',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const boardId = await boardIn(workspaceId, owner.userId);
      const cardId = await cardIn(boardId);
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const before = await storedState(boardId);
      const response = await read(caller.token, boardId);
      const [status, code] = READ[state];
      if (code === 'OK') {
        const summary = expectSummary(response);
        expect(summary.board.id).toBe(boardId);
        expect(cardsByColumn(summary).TO_DO).toEqual([cardId]);
      } else {
        expectError(response, code, status);
      }
      expect(await storedState(boardId)).toEqual(before);
    },
  );

  it('answers the board, its workspace and six columns in workflow order when review is required', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    await fixtureClient().query(`UPDATE workspaces SET timezone = 'Asia/Jakarta' WHERE id = $1`, [
      workspaceId,
    ]);
    const boardId = await boardIn(workspaceId, owner.userId);
    const cancelled = await cancelledCardIn(boardId, workspaceId, owner.userId);
    const summary = expectSummary(await read(owner.token, boardId));
    const [stored] = await testDb().prisma.$queryRaw<{ name: string }[]>`
      SELECT name FROM workspaces WHERE id = ${workspaceId}::uuid`;
    expect(summary.workspace).toEqual({
      id: workspaceId,
      name: stored?.name,
      reviewRequired: true,
      timezone: 'Asia/Jakarta',
    });
    expect(summary.board).toMatchObject({
      id: boardId,
      workspaceId,
      status: 'ACTIVE',
      archivedAt: null,
      boardRevision: 0,
    });
    expect(summary.columns.map(({ status, label }) => [status, label])).toEqual([
      ['TO_DO', 'To Do'],
      ['IN_PROGRESS', 'In Progress'],
      ['AWAITING_REVIEW', 'Awaiting Review'],
      ['IN_REVIEW', 'In Review'],
      ['DONE', 'Done'],
      ['CANCELLED', 'Cancelled'],
    ]);
    // Cancelled cards are sent: the client shows them through a filter (design.md §4.4).
    expect(cardsByColumn(summary).CANCELLED).toEqual([cancelled]);
  });

  it('answers four columns, CANCELLED last, when review is not required, and leaves out a card in a review status', async () => {
    const { owner, organization } = await ownedOrganization();
    const workspaceId = await workspaceIn(organization.id, owner.userId);
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      workspaceId,
    ]);
    const boardId = await boardIn(workspaceId, owner.userId);
    const toDo = await cardIn(boardId);
    // Only a fixture reaches this state: the policy locks at the first card (FR-11).
    await cardIn(boardId, { status: 'AWAITING_REVIEW', reviewerUserId: owner.userId });
    const summary = expectSummary(await read(owner.token, boardId));
    expect(summary.workspace.reviewRequired).toBe(false);
    expect(cardsByColumn(summary)).toEqual({
      TO_DO: [toDo],
      IN_PROGRESS: [],
      DONE: [],
      CANCELLED: [],
    });
    expect(summary.columns.map(({ status }) => status)).toEqual([
      'TO_DO',
      'IN_PROGRESS',
      'DONE',
      'CANCELLED',
    ]);
  });

  it('puts each card in its status column in shared order, and no card of another board', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const reviewerUserId = owner.userId;
    // Inserted against their positions, so an order by ID or by insertion would differ.
    const third = await cardIn(boardId, { columnPosition: 3 });
    const first = await cardIn(boardId, { columnPosition: 1 });
    const second = await cardIn(boardId, { columnPosition: 2 });
    const working = await cardIn(boardId, { status: 'IN_PROGRESS' });
    const awaiting = await cardIn(boardId, { status: 'AWAITING_REVIEW', reviewerUserId });
    const reviewing = await cardIn(boardId, { status: 'IN_REVIEW', reviewerUserId });
    await cardIn(await boardIn(workspaceId, owner.userId));
    await cardIn(await boardIn(await workspaceIn(organizationId, owner.userId), owner.userId));
    expect(cardsByColumn(expectSummary(await read(owner.token, boardId)))).toEqual({
      TO_DO: [first, second, third],
      IN_PROGRESS: [working],
      AWAITING_REVIEW: [awaiting],
      IN_REVIEW: [reviewing],
      DONE: [],
      CANCELLED: [],
    });
  });

  it('answers every field of a card with its assignee and reviewer names, created at its CREATED change', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const [assignee, reviewer] = [await account(), await account()];
    const names = [recordSecret(`Assignee ${uuidv7()}`), recordSecret(`Reviewer ${uuidv7()}`)];
    await fixtureClient().query('UPDATE users SET name = $2 WHERE id = $1', [
      assignee.userId,
      names[0],
    ]);
    await fixtureClient().query('UPDATE users SET name = $2 WHERE id = $1', [
      reviewer.userId,
      names[1],
    ]);
    const cardId = await cardIn(boardId, {
      status: 'IN_PROGRESS',
      priority: 'HIGH',
      dueAt: '2026-12-24T17:00:00.000Z',
      assigneeUserId: assignee.userId,
      reviewerUserId: reviewer.userId,
    });
    const other = await cardIn(boardId, { assigneeUserId: assignee.userId });
    // The creation time is when the CREATED change was persisted, not the row's created_at.
    await fixtureClient().query(
      `UPDATE cards SET created_at = '2026-01-09T00:00:00Z', revision_requested = true,
              version = 7, title = $2 WHERE id = $1`,
      [cardId, 'Ship the release'],
    );
    await fixtureClient().query(
      `UPDATE card_changes SET persisted_at = '2026-01-02T03:04:05.678Z'
        WHERE card_id = $1 AND change_type = 'CREATED'`,
      [cardId],
    );
    // A later change of the card does not move its creation time.
    await insertCardChange(fixtureClient(), {
      cardId,
      changeType: 'METADATA_EDITED',
      actorUserId: owner.userId,
      persistedAt: new Date('2026-02-01T00:00:00.000Z'),
      resultingCardVersion: 1,
    });
    const summary = expectSummary(await read(owner.token, boardId));
    expect(summary.columns.find((column) => column.status === 'IN_PROGRESS')?.cards).toEqual([
      {
        id: cardId,
        title: 'Ship the release',
        status: 'IN_PROGRESS',
        priority: 'HIGH',
        dueAt: '2026-12-24T17:00:00.000Z',
        columnPosition: 1,
        revisionRequested: true,
        version: 7,
        // Its signed content is proven in context-ref.e2e-spec.ts.
        contextRef: expect.any(String) as unknown,
        createdAt: '2026-01-02T03:04:05.678Z',
        assignee: { id: assignee.userId, name: names[0] },
        reviewer: { id: reviewer.userId, name: names[1] },
        // Neither user is a member of the workspace (FR-20).
        heldRoles: ['ASSIGNEE', 'REVIEWER'],
        openCase: null,
        outcome: null,
        deletion: null,
      },
    ]);
    expect(summary.columns[0]?.cards).toEqual([
      expect.objectContaining({
        id: other,
        priority: 'NORMAL',
        dueAt: null,
        revisionRequested: false,
        version: 0,
        assignee: { id: assignee.userId, name: names[0] },
        reviewer: null,
      }),
    ]);
  });

  // The fixed query count with many cards is proven by board-summary.int-spec.ts.
  it('derives heldRoles of every card from the memberships (FR-20, Q-05)', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [member.workspaceEpisodeId],
    );
    const gone = await account();
    const valid = await cardIn(boardId, {
      status: 'IN_PROGRESS',
      columnPosition: 0,
      assigneeUserId: member.userId,
      reviewerUserId: owner.userId,
    });
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [owner.workspaceEpisodeId],
    );
    for (let position = 1; position <= 40; position += 1) {
      await cardIn(boardId, {
        status: 'IN_PROGRESS',
        columnPosition: position,
        assigneeUserId: position % 2 === 0 ? gone.userId : member.userId,
        reviewerUserId: position % 3 === 0 ? gone.userId : owner.userId,
      });
    }
    const summary = expectSummary(await read(owner.token, boardId));
    const cards = summary.columns.find((column) => column.status === 'IN_PROGRESS')?.cards ?? [];
    expect(cards).toHaveLength(41);
    expect(cards[0]).toMatchObject({ id: valid, heldRoles: [] });
    for (const [position, card] of cards.entries()) {
      if (position === 0) continue;
      const held = [
        ...(position % 2 === 0 ? ['ASSIGNEE'] : []),
        ...(position % 3 === 0 ? ['REVIEWER'] : []),
      ];
      expect(card.heldRoles).toEqual(held);
    }
  });

  it('shows a label change in the next summary', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const label = recordSecret(`Backlog ${uuidv7().slice(-8)}`);
    expect(
      (
        await as(owner.token)
          .patch(`/workspaces/${workspaceId}/status-labels`)
          .send({ labels: { TO_DO: label } })
      ).status,
    ).toBe(200);
    const summary = expectSummary(await read(owner.token, boardId));
    expect(summary.columns.map((column) => column.label)).toEqual([
      label,
      'In Progress',
      'Awaiting Review',
      'In Review',
      'Done',
      'Cancelled',
    ]);
  });

  it('shows a timezone change in the next summary with every due instant unchanged (V-12)', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    await cardIn(boardId, { dueAt: '2026-12-24T17:00:00.000Z' });
    await cardIn(boardId, { dueAt: '2026-12-31T23:30:00.000Z' });
    await cardIn(boardId);
    const dues = (summary: BoardSummary) =>
      summary.columns.flatMap((column) => column.cards.map((card) => [card.id, card.dueAt]));
    const before = expectSummary(await read(owner.token, boardId));
    expect(before.workspace.timezone).toBe('UTC');
    expect(
      (await as(owner.token).patch(`/workspaces/${workspaceId}`).send({ timezone: 'Asia/Tokyo' }))
        .status,
    ).toBe(200);
    const after = expectSummary(await read(owner.token, boardId));
    expect(after.workspace.timezone).toBe('Asia/Tokyo');
    expect(dues(after)).toEqual(dues(before));
    expect(dues(after).map(([, dueAt]) => dueAt)).toEqual([
      '2026-12-24T17:00:00.000Z',
      '2026-12-31T23:30:00.000Z',
      null,
    ]);
  });

  it('answers a created card with its creation time: the anchored time of its CREATED change', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const cardId = await cardIn(boardId);
    const [created] = await testDb().prisma.$queryRaw<{ at: Date; later: boolean }[]>`
      SELECT ch.persisted_at AS at, ch.persisted_at > c.created_at AS later
        FROM card_changes ch JOIN cards c ON c.id = ch.card_id
       WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'CREATED'`;
    // The anchor is sampled after the card row is written, so the two times differ.
    expect(created?.later).toBe(true);
    const [card] = expectSummary(await read(owner.token, boardId)).columns[0]?.cards ?? [];
    expect(card).toMatchObject({ id: cardId, createdAt: created?.at.toISOString() });
  });

  it('answers an archived board with its status', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId, 'ARCHIVED');
    const summary = expectSummary(await read(owner.token, boardId));
    expect(summary.board.status).toBe('ARCHIVED');
    expect(summary.board.archivedAt).not.toBeNull();
  });

  // A read takes no lock (System Design §4.8.3). The answer races a check of pg_stat_activity,
  // so a read that waits on a held row fails at once, and the holder is always rolled back.
  it('reads while the organization, workspace, board and card rows are locked FOR UPDATE', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const cardId = await cardIn(boardId);
    const holder = await openClient();
    let answered = false;
    let request: Promise<Response> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      await holder.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
      await holder.query('SELECT id FROM boards WHERE id = $1 FOR UPDATE', [boardId]);
      await holder.query('SELECT id FROM cards WHERE id = $1 FOR UPDATE', [cardId]);
      request = read(owner.token, boardId).then((response) => {
        answered = true;
        return response;
      });
      expect(await backendBlockedBy(holderPid(holder), () => answered)).toBeNull();
      expect(cardsByColumn(expectSummary(await request)).TO_DO).toEqual([cardId]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await request?.catch(() => undefined);
    }
  });

  it('answers 404 for an unknown board and one of another organization, 400 for a malformed ID, 401 without a session and 403 for an unverified email', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    const other = await ownedWorkspace();
    const otherBoard = await boardIn(other.workspaceId, other.owner.userId);
    expectError(await read(owner.token, otherBoard), 'NOT_FOUND', 404);
    expectError(await read(owner.token, uuidv7()), 'NOT_FOUND', 404);
    expectFields(await read(owner.token, 'not-an-id'), ['params.boardId']);
    expectError(await api().get(`/boards/${boardId}`), 'UNAUTHENTICATED', 401);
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
    expectError(await read(unverified.token, boardId), 'EMAIL_NOT_VERIFIED', 403);
  });
});

describe('PUT /boards/:boardId/preference', () => {
  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const boardId = await boardIn(workspaceId, owner.userId);
      const caller = await workspaceActorIn(workspaceId, organization.id, state);
      const mark = logMark();
      const response = await prefer(caller.token, boardId, { sortMode: 'AUTOMATIC' });
      const [status, code] = READ[state];
      const lines = logged('board.preference', mark);
      expect(lines.map((line) => Object.keys(line).sort())).toEqual([LOG_FIELDS]);
      expect(lines[0]).toMatchObject({
        level: code === 'OK' ? INFO : WARN,
        outcome: code,
        userId: caller.userId,
        organizationId: organization.id,
        workspaceId,
        boardId,
      });
      if (code === 'OK') {
        expectPreference(response, 'AUTOMATIC');
        expect(await preferencesOf(boardId)).toEqual({ [caller.userId]: 'AUTOMATIC' });
        return;
      }
      expectError(response, code, status);
      expect(await preferencesOf(boardId)).toEqual({});
    },
  );

  it('reads MANUAL without a stored preference, then the mode last set', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    expect(expectSummary(await read(owner.token, boardId)).sortMode).toBe('MANUAL');
    expect(await preferencesOf(boardId)).toEqual({});
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
    expect(expectSummary(await read(owner.token, boardId)).sortMode).toBe('AUTOMATIC');
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'MANUAL' }), 'MANUAL');
    expect(expectSummary(await read(owner.token, boardId)).sortMode).toBe('MANUAL');
    expect(await preferencesOf(boardId)).toEqual({ [owner.userId]: 'MANUAL' });
  });

  it('stores MANUAL on a first request and writes nothing when it is repeated', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'MANUAL' }), 'MANUAL');
    expect(await preferencesOf(boardId)).toEqual({ [owner.userId]: 'MANUAL' });
    const before = await storedState(boardId);
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'MANUAL' }), 'MANUAL');
    expect(await storedState(boardId)).toEqual(before);
  });

  it('writes nothing when the mode does not change', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
    const before = await storedState(boardId);
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
    expect(await storedState(boardId)).toEqual(before);
  });

  it('keeps the shared order: positions and revision unchanged, the summary in shared order (V-12, AC-34)', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    // The personal order is the reverse of the shared one.
    const shared = [
      await cardIn(boardId, { priority: 'LOW' }),
      await cardIn(boardId, { priority: 'NORMAL', dueAt: '2026-12-31T00:00:00.000Z' }),
      await cardIn(boardId, { priority: 'NORMAL', dueAt: '2026-12-24T00:00:00.000Z' }),
      await cardIn(boardId, { priority: 'HIGH' }),
    ];
    // Set after the cards, whose creation advanced it.
    await fixtureClient().query('UPDATE boards SET board_revision = 4 WHERE id = $1', [boardId]);
    const cards = async () =>
      testDb().prisma.$queryRaw<unknown[]>`
        SELECT to_jsonb(c) AS row FROM cards c WHERE c.board_id = ${boardId}::uuid ORDER BY c.id`;
    const before = await cards();
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
    expect(await cards()).toEqual(before);
    const summary = expectSummary(await read(owner.token, boardId));
    expect(summary.sortMode).toBe('AUTOMATIC');
    expect(summary.board.boardRevision).toBe(4);
    expect(cardsByColumn(summary).TO_DO).toEqual(shared);
  });

  it('changes only the caller own mode: another reader still reads MANUAL', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const boardId = await boardIn(workspaceId, owner.userId);
    const sibling = await boardIn(workspaceId, owner.userId);
    expectPreference(await prefer(member.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
    expect(expectSummary(await read(owner.token, boardId)).sortMode).toBe('MANUAL');
    expect(expectSummary(await read(member.token, sibling)).sortMode).toBe('MANUAL');
    expect(expectSummary(await read(member.token, boardId)).sortMode).toBe('AUTOMATIC');
    expect(await preferencesOf(boardId)).toEqual({ [member.userId]: 'AUTOMATIC' });
  });

  it('accepts the mode on an archived board', async () => {
    const { workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId, 'ARCHIVED');
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
    const summary = expectSummary(await read(owner.token, boardId));
    expect(summary).toMatchObject({ sortMode: 'AUTOMATIC', board: { status: 'ARCHIVED' } });
  });

  it('lets an Organization Owner read and choose a mode whatever their own workspace episode is', async () => {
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
      expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
      expect(expectSummary(await read(owner.token, boardId)).sortMode).toBe('AUTOMATIC');
    }
  });

  it('takes only the organization row FOR SHARE', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const outsider = await workspaceActorIn(
      workspaceId,
      organizationId,
      'deactivated in workspace',
    );
    const boardId = await boardIn(workspaceId, owner.userId);
    const locks: LockEvent[] = [];
    useTransactionHooks({
      beforeLock: (event) => {
        if (event.label === 'board.preference') locks.push(event);
      },
    });
    expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
    expectError(await prefer(outsider.token, boardId, { sortMode: 'AUTOMATIC' }), 'FORBIDDEN', 403);
    const organization = {
      level: 'organization',
      table: 'organizations',
      ids: [organizationId],
      mode: 'SHARE',
    };
    expect(locks.map(({ level, table, ids, mode }) => ({ level, table, ids, mode }))).toEqual([
      organization,
      organization,
    ]);
  });

  it('reads the authority under the lock: waits for a deactivation, then answers 403', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const boardId = await boardIn(workspaceId, owner.userId);
    const holder = await openClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      await holder.query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
          WHERE workspace_id = $1 AND user_id = $2`,
        [workspaceId, member.userId],
      );
      // supertest sends a request only once it is awaited or then'd.
      const write = prefer(member.token, boardId, { sortMode: 'AUTOMATIC' }).then((r) => r);
      const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
      expect(wait.blockingPids).toEqual([holderPid(holder)]);
      await holder.query('COMMIT');
      expectError(await write, 'FORBIDDEN', 403);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await preferencesOf(boardId)).toEqual({});
  });

  it('answers 404 for an unknown board and one of another organization, writing nothing', async () => {
    const { owner } = await ownedWorkspace();
    const other = await ownedWorkspace();
    const otherBoard = await boardIn(other.workspaceId, other.owner.userId);
    const mark = logMark();
    expectError(await prefer(owner.token, otherBoard, { sortMode: 'AUTOMATIC' }), 'NOT_FOUND', 404);
    expectError(await prefer(owner.token, uuidv7(), { sortMode: 'AUTOMATIC' }), 'NOT_FOUND', 404);
    expect(await preferencesOf(otherBoard)).toEqual({});
    // A known board names its workspace and organization; an unknown one cannot.
    expect(logged('board.preference', mark).map((line) => Object.keys(line).sort())).toEqual([
      LOG_FIELDS,
      LOG_FIELDS.filter((field) => field !== 'organizationId' && field !== 'workspaceId'),
    ]);
  });

  it('answers 400 with the field paths and writes nothing for an invalid body or ID, 401 without a session and 403 for an unverified email', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const boardId = await boardIn(workspaceId, owner.userId);
    expectFields(await prefer(owner.token, boardId, {}), ['body.sortMode']);
    expectFields(await prefer(owner.token, boardId, { sortMode: 'manual' }), ['body.sortMode']);
    expectFields(await prefer(owner.token, boardId, { sortMode: null }), ['body.sortMode']);
    expectFields(await prefer(owner.token, boardId, { sortMode: 'MANUAL', userId: owner.userId }), [
      'body.userId',
    ]);
    expectFields(await prefer(owner.token, 'not-an-id', { sortMode: 'MANUAL' }), [
      'params.boardId',
    ]);
    expectError(
      await api().put(`/boards/${boardId}/preference`).send({ sortMode: 'MANUAL' }),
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
    });
    expectError(
      await prefer(unverified.token, boardId, { sortMode: 'MANUAL' }),
      'EMAIL_NOT_VERIFIED',
      403,
    );
    expect(await preferencesOf(boardId)).toEqual({});
  });
});

it('shares the 120 workspace writes per account and hour with the other workspace writes, then answers 429', async () => {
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
    const sortMode = attempt % 2 === 0 ? 'AUTOMATIC' : 'MANUAL';
    expectPreference(await prefer(owner.token, boardId, { sortMode }), sortMode);
  }
  const before = await preferencesOf(boardId);
  expectLimited(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 3600);
  expectLimited(
    await as(owner.token).patch(`/workspaces/${workspaceId}`).send({ name: 'One too many' }),
    3600,
  );
  expect(await preferencesOf(boardId)).toEqual(before);
  // The summary is a read and has no limit.
  expect(expectSummary(await read(owner.token, boardId)).sortMode).toBe('MANUAL');
});

it('never logs a board, card, label or user name, an email address, a token or a cookie', async () => {
  const { workspaceId, owner } = await ownedWorkspace();
  const boardId = await boardIn(workspaceId, owner.userId);
  await cardIn(boardId);
  expectSummary(await read(owner.token, boardId));
  expectPreference(await prefer(owner.token, boardId, { sortMode: 'AUTOMATIC' }), 'AUTOMATIC');
  expectNoSecretLogged();
});
