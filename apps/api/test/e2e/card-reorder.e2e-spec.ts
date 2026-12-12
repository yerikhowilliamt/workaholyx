// The shared reorder through HTTP on real PostgreSQL: `POST /cards/:cardId/move` (FR-39, D-17,
// System Design §4.6, §6.2). An effective Workspace Owner moves a card within its column by its
// new neighbors and the board revision the order was read at; neighbors are resolved in the full
// column, so cards a filter hid keep their relative order (V-12). A move writes no card change,
// gives no card a version and advances `boardRevision`. An order read at another revision, or
// neighbors that do not fit the column, answer ORDER_STALE. Cards are created and moved through
// the API.
import {
  boardSummarySchema,
  cardMoveResultSchema,
  type ErrorCode,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Client } from 'pg';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { CARD_PATHS, type PathLock } from '../support/card-paths';
import { cardContextRef, insertBoard } from '../support/fixtures';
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
  logged,
  lockWaiterPid,
  logMark,
  openClient,
  ownedWorkspace,
  rateLimiter,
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
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const moveEnvelope = successEnvelopeSchema(cardMoveResultSchema);
const summaryEnvelope = successEnvelopeSchema(boardSummarySchema);

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  /** An effective Workspace Owner, assigned to nothing. */
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer };
}

async function newCard(s: Setup, boardId = s.boardId): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: s.assignee.userId,
      reviewerUserId: s.reviewer.userId,
    });
  expect(response.status).toBe(200);
  return (response.body as { data: { cardId: string } }).data.cardId;
}

/** `count` new cards in the To Do column, in their order there. */
async function newCards(s: Setup, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) ids.push(await newCard(s));
  return ids;
}

const start = async (s: Setup, cardId: string): Promise<void> => {
  const response = await as(s.assignee.token)
    .post(`/cards/${cardId}/start`)
    .send({
      operationId: uuidv7(),
      expectedVersion: 0,
      contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, cardId, { version: 0 }),
    });
  expect(response.status).toBe(200);
};

const moveBody = (
  boardRevision: number,
  previousCardId: string | null,
  nextCardId: string | null,
): Record<string, unknown> => ({
  operationId: uuidv7(),
  boardRevision,
  previousCardId,
  nextCardId,
});

const move = (token: string, cardId: string, body: object) =>
  as(token).post(`/cards/${cardId}/move`).send(body);

function expectMoved(response: Response): { cardId: string; boardRevision: number } {
  expect(response.status).toBe(200);
  const parsed = moveEnvelope.parse(response.body);
  expect(parsed).toMatchObject({ errors: null, code: 'OK', status: 200 });
  return parsed.data;
}

async function boardRevision(boardId: string): Promise<number> {
  const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  if (board === undefined) throw new Error('No such board.');
  return board.revision;
}

/** The card IDs of every column of the board in the shared order; each column must be dense. */
async function positions(boardId: string): Promise<Record<string, string[]>> {
  const rows = await testDb().prisma.$queryRaw<{ id: string; status: string; position: number }[]>`
    SELECT id, status::text AS status, column_position AS position FROM cards
     WHERE board_id = ${boardId}::uuid ORDER BY status, column_position`;
  const columns: Record<string, string[]> = {};
  for (const row of rows) {
    const column = (columns[row.status] ??= []);
    expect(row.position).toBe(column.length);
    column.push(row.id);
  }
  return columns;
}

/** What a move may never write: every card's row but its position, changes, jobs, preferences. */
async function untouched(boardId: string): Promise<unknown> {
  return testDb().prisma.$queryRaw`
    SELECT (SELECT jsonb_agg(to_jsonb(c) - 'column_position' ORDER BY c.id) FROM cards c
             WHERE c.board_id = ${boardId}::uuid) AS cards,
           (SELECT count(*)::integer FROM card_changes ch JOIN cards c ON c.id = ch.card_id
             WHERE c.board_id = ${boardId}::uuid) AS changes,
           (SELECT count(*)::integer FROM jobs j JOIN cards c ON c.id::text = j.payload ->> 'cardId'
             WHERE c.board_id = ${boardId}::uuid) AS jobs,
           (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.user_id) FROM user_board_preferences p
             WHERE p.board_id = ${boardId}::uuid) AS preferences`;
}

/** Everything a refused or unauthorized move must leave as it was. */
async function stateOf(boardId: string): Promise<unknown> {
  return {
    positions: await positions(boardId),
    revision: await boardRevision(boardId),
    rest: await untouched(boardId),
  };
}

async function receiptOf(operationId: unknown): Promise<Record<string, unknown> | undefined> {
  const [row] = await testDb().prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT actor_user_id AS "actorUserId", command_type AS "commandType",
           target_type AS "targetType", target_id AS "targetId", card_id AS "cardId",
           status::text AS status, outcome_code AS "outcomeCode", result_ref AS "resultRef"
      FROM operation_receipts WHERE id = ${String(operationId)}::uuid`;
  return row;
}

async function summaryOrder(token: string, boardId: string): Promise<Record<string, string[]>> {
  const response = await as(token).get(`/boards/${boardId}`);
  expect(response.status).toBe(200);
  const { columns } = summaryEnvelope.parse(response.body).data;
  return Object.fromEntries(
    columns.map((column) => [column.status, column.cards.map((card) => card.id)]),
  );
}

/** Refuses `body` for `cardId` with `code`, stores the refusal and changes nothing. */
async function expectStoredRefusal(
  s: Setup,
  token: string,
  cardId: string,
  body: Record<string, unknown>,
  code: ErrorCode,
  status = 409,
): Promise<void> {
  const before = await stateOf(s.boardId);
  expectError(await move(token, cardId, body), code, status);
  expect(await receiptOf(body.operationId)).toMatchObject({
    status: 'REJECTED',
    outcomeCode: code,
    resultRef: null,
  });
  expect(await stateOf(s.boardId)).toEqual(before);
}

describe('a move within the column (FR-39, System Design §6.2)', () => {
  it.each([
    ['to the top', 3, null, 0, [3, 0, 1, 2]],
    ['to the bottom', 0, 3, null, [1, 2, 3, 0]],
    ['between two cards', 0, 2, 3, [1, 2, 0, 3]],
    ['up between two cards', 3, 0, 1, [0, 3, 1, 2]],
  ] as const)(
    'moves a card %s, keeps the column dense and answers the new revision',
    async (_name, card, previous, next, expected) => {
      const s = await setup();
      const cards = await newCards(s, 4);
      const at = (index: number | null) => (index === null ? null : cards[index]);
      const revision = await boardRevision(s.boardId);
      const before = await untouched(s.boardId);
      const body = moveBody(revision, at(previous) ?? null, at(next) ?? null);
      const cardId = cards[card] ?? '';

      expect(expectMoved(await move(s.owner.token, cardId, body))).toEqual({
        cardId,
        boardRevision: revision + 1,
      });
      expect(await positions(s.boardId)).toEqual({ TO_DO: expected.map((index) => cards[index]) });
      expect(await boardRevision(s.boardId)).toBe(revision + 1);
      // No card change, no card version, no job: a move is not disputable (D-17).
      expect(await untouched(s.boardId)).toEqual(before);
      expect(await receiptOf(body.operationId)).toEqual({
        actorUserId: s.owner.userId,
        commandType: 'card.move',
        targetType: 'card',
        targetId: cardId,
        cardId,
        status: 'APPLIED',
        outcomeCode: 'OK',
        resultRef: { cardId, boardRevision: revision + 1 },
      });
    },
  );

  it('moves the only card of its column with no neighbor', async () => {
    const s = await setup();
    const [cardId = ''] = await newCards(s, 1);
    const revision = await boardRevision(s.boardId);
    expectMoved(await move(s.owner.token, cardId, moveBody(revision, null, null)));
    expect(await boardRevision(s.boardId)).toBe(revision + 1);
  });

  it('applies a move to the place the card has and still advances the revision', async () => {
    const s = await setup();
    const cards = await newCards(s, 3);
    const revision = await boardRevision(s.boardId);
    const body = moveBody(revision, cards[0] ?? null, cards[2] ?? null);
    expectMoved(await move(s.owner.token, cards[1] ?? '', body));
    expect(await positions(s.boardId)).toEqual({ TO_DO: cards });
    expect(await boardRevision(s.boardId)).toBe(revision + 1);
  });

  it('moves within another column and leaves the other columns and every status as they were', async () => {
    const s = await setup();
    const cards = await newCards(s, 5);
    for (const index of [1, 2, 3]) await start(s, cards[index] ?? '');
    const [a, b, c, d, e] = cards;
    expect(await positions(s.boardId)).toEqual({ TO_DO: [a, e], IN_PROGRESS: [b, c, d] });
    expectMoved(
      await move(s.owner.token, d ?? '', moveBody(await boardRevision(s.boardId), null, b ?? null)),
    );
    expect(await positions(s.boardId)).toEqual({ TO_DO: [a, e], IN_PROGRESS: [d, b, c] });
  });

  // V-12: the owner sees the column through a filter that hides b, c and d, and drops e between
  // the visible a and f. The neighbors are resolved in the full column: e goes directly after a,
  // and the hidden cards stay together, in their order, after it (AC-34).
  it('V-12: a filtered move keeps the relative order of every other card', async () => {
    const s = await setup();
    const cards = await newCards(s, 6);
    const [a, b, c, d, e, f] = cards;
    const before = await summaryOrder(s.owner.token, s.boardId);
    expect(before.TO_DO).toEqual(cards);

    expectMoved(
      await move(
        s.owner.token,
        e ?? '',
        moveBody(await boardRevision(s.boardId), a ?? null, f ?? null),
      ),
    );

    const after = await summaryOrder(s.owner.token, s.boardId);
    expect(after.TO_DO).toEqual([a, e, b, c, d, f]);
    const others = (order: string[] | undefined) => (order ?? []).filter((id) => id !== e);
    expect(others(after.TO_DO)).toEqual(others(before.TO_DO));
    // Members see the shared order as the default (AC-34).
    expect((await summaryOrder(s.assignee.token, s.boardId)).TO_DO).toEqual(after.TO_DO);
  });

  it('leaves the personal sort of another user as it was (AC-34)', async () => {
    const s = await setup();
    const cards = await newCards(s, 3);
    const prefer = await api()
      .put(`/boards/${s.boardId}/preference`)
      .set('Cookie', cookie(s.assignee.token))
      .send({ sortMode: 'AUTOMATIC' });
    expect(prefer.status).toBe(200);
    const before = await untouched(s.boardId);

    expectMoved(
      await move(
        s.owner.token,
        cards[2] ?? '',
        moveBody(await boardRevision(s.boardId), null, cards[0] ?? null),
      ),
    );

    expect(await untouched(s.boardId)).toEqual(before);
    const summary = await as(s.assignee.token).get(`/boards/${s.boardId}`);
    expect(summaryEnvelope.parse(summary.body).data.sortMode).toBe('AUTOMATIC');
  });

  // FR-12 holds status changes; a move changes no status (System Design §4.6).
  it.each(['ASSIGNEE', 'REVIEWER'] as const)(
    'moves a card whose %s assignment is on hold',
    async (role) => {
      const s = await setup();
      const cards = await newCards(s, 2);
      const holder = role === 'ASSIGNEE' ? s.assignee : s.reviewer;
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
          WHERE id = $1`,
        [holder.workspaceEpisodeId],
      );
      const detail = await as(s.owner.token).get(`/cards/${cards[1] ?? ''}`);
      expect((detail.body as { data: { heldRoles: string[] } }).data.heldRoles).toEqual([role]);
      expectMoved(
        await move(
          s.owner.token,
          cards[1] ?? '',
          moveBody(await boardRevision(s.boardId), null, cards[0] ?? null),
        ),
      );
      expect(await positions(s.boardId)).toEqual({ TO_DO: [cards[1], cards[0]] });
    },
  );

  // Every earlier test moves once in a fresh column, where the order of the IDs is the shared
  // order; the second move here meets a column whose shared order differs from it.
  it('resolves a second move against the stored order', async () => {
    const s = await setup();
    const [a = '', b = '', c = '', d = ''] = await newCards(s, 4);
    expectMoved(await move(s.owner.token, d, moveBody(await boardRevision(s.boardId), null, a)));
    expect(await positions(s.boardId)).toEqual({ TO_DO: [d, a, b, c] });
    expectMoved(await move(s.owner.token, a, moveBody(await boardRevision(s.boardId), c, null)));
    expect(await positions(s.boardId)).toEqual({ TO_DO: [d, b, c, a] });
    expectMoved(await move(s.owner.token, b, moveBody(await boardRevision(s.boardId), d, c)));
    expect(await positions(s.boardId)).toEqual({ TO_DO: [d, b, c, a] });
    expectMoved(await move(s.owner.token, c, moveBody(await boardRevision(s.boardId), null, d)));
    expect(await positions(s.boardId)).toEqual({ TO_DO: [c, d, b, a] });
  });
});

describe('an order that does not match the board (D-17): ORDER_STALE', () => {
  it.each([
    ['older', -1],
    ['newer', 1],
  ])('refuses a revision %s than the board, and stores it', async (_name, offset) => {
    const s = await setup();
    const cards = await newCards(s, 3);
    const body = moveBody((await boardRevision(s.boardId)) + offset, null, cards[0] ?? null);
    await expectStoredRefusal(s, s.owner.token, cards[2] ?? '', body, 'ORDER_STALE');
  });

  it('refuses neighbors that do not fit the column, and stores each refusal', async () => {
    const s = await setup();
    const cards = await newCards(s, 4);
    const [a = '', b = '', c = '', d = ''] = cards;
    await start(s, d);
    const otherBoard = await insertBoard(fixtureClient(), {
      workspaceId: s.workspaceId,
      createdByUserId: s.owner.userId,
      name: uniqueBoardName(),
    });
    const elsewhere = await newCard(s, otherBoard);
    const revision = await boardRevision(s.boardId);
    const cases: [string | null, string | null][] = [
      [d, null], // a neighbor in another column of the board
      [null, d],
      [d, b], // one neighbor in the column, the other not
      [b, d],
      [elsewhere, b],
      [b, uuidv7()],
      [elsewhere, null], // a neighbor on another board
      [null, uuidv7()], // a card that does not exist
      [a, null], // the moved card itself
      [null, a],
      [c, b], // next before previous
      [b, b],
      [null, null], // no neighbor in a column with other cards
    ];
    for (const [previous, next] of cases) {
      await expectStoredRefusal(
        s,
        s.owner.token,
        a,
        moveBody(revision, previous, next),
        'ORDER_STALE',
      );
    }
  });
});

describe('every caller of the authorization matrix', () => {
  const MATRIX: Record<WorkspaceActorState, [number, ErrorCode | 'OK', boolean]> = {
    none: [404, 'NOT_FOUND', false],
    'organization member': [404, 'NOT_FOUND', false],
    'deactivated organization member': [404, 'NOT_FOUND', false],
    'ended in workspace': [404, 'NOT_FOUND', false],
    'deactivated in workspace': [403, 'FORBIDDEN', false],
    'deactivated in organization': [403, 'FORBIDDEN', false],
    'workspace member': [403, 'FORBIDDEN', true],
    'workspace owner': [200, 'OK', true],
    'organization owner': [403, 'FORBIDDEN', true],
    'other workspace owner': [404, 'NOT_FOUND', false],
  };

  it.each(WORKSPACE_ACTOR_STATES)('a caller who is %s gets the matrix cell', async (state) => {
    const s = await setup();
    const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
    const [status, code, stored] = MATRIX[state];
    const cards = await newCards(s, 2);
    const before = await stateOf(s.boardId);
    const body = moveBody(await boardRevision(s.boardId), null, cards[0] ?? null);
    const response = await move(caller.token, cards[1] ?? '', body);
    if (code === 'OK') {
      expectMoved(response);
      expect(await positions(s.boardId)).toEqual({ TO_DO: [cards[1], cards[0]] });
      return;
    }
    expectError(response, code, status);
    expect(await stateOf(s.boardId)).toEqual(before);
    const receipt = await receiptOf(body.operationId);
    if (stored) {
      expect(receipt).toMatchObject({ status: 'REJECTED', outcomeCode: code });
    } else {
      expect(receipt).toBeUndefined();
    }
  });

  // Ordering is not a transition: the card's assignee and reviewer may not reorder (FR-39).
  it('refuses the assignee and the reviewer who are not owners, and stores it', async () => {
    const s = await setup();
    const cards = await newCards(s, 2);
    const revision = await boardRevision(s.boardId);
    for (const caller of [s.assignee, s.reviewer]) {
      await expectStoredRefusal(
        s,
        caller.token,
        cards[1] ?? '',
        moveBody(revision, null, cards[0] ?? null),
        'FORBIDDEN',
        403,
      );
    }
  });
});

describe('the board, the workspace and the order of the checks', () => {
  const archive = (s: Setup) =>
    fixtureClient().query(
      `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
        WHERE id = $1`,
      [s.boardId, s.owner.userId],
    );

  it('checks the authority before the revision: a stale member gets 403', async () => {
    const s = await setup();
    const cards = await newCards(s, 2);
    const body = moveBody(99, null, cards[0] ?? null);
    await expectStoredRefusal(s, s.assignee.token, cards[1] ?? '', body, 'FORBIDDEN', 403);
  });

  it('refuses an archived board with BOARD_ARCHIVED, owners included, before the revision', async () => {
    const s = await setup();
    const cards = await newCards(s, 2);
    await archive(s);
    const revision = await boardRevision(s.boardId);
    for (const boardRevisionSent of [revision, revision + 7]) {
      await expectStoredRefusal(
        s,
        s.owner.token,
        cards[1] ?? '',
        moveBody(boardRevisionSent, null, cards[0] ?? null),
        'BOARD_ARCHIVED',
      );
    }
    // The authority before the board.
    expectError(
      await move(s.assignee.token, cards[1] ?? '', moveBody(revision, null, cards[0] ?? null)),
      'FORBIDDEN',
      403,
    );
  });

  // No route returns a workspace to pending; the check guards the command all the same.
  it('refuses a card of a pending workspace with WORKSPACE_NOT_ACTIVE, before the board', async () => {
    const s = await setup();
    const cards = await newCards(s, 2);
    await archive(s);
    await fixtureClient().query(
      `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
      [s.workspaceId],
    );
    const body = moveBody(await boardRevision(s.boardId), null, cards[0] ?? null);
    await expectStoredRefusal(s, s.owner.token, cards[1] ?? '', body, 'WORKSPACE_NOT_ACTIVE');
    // The authority before the workspace (the order of the stored refusals of every card command).
    const member = moveBody(await boardRevision(s.boardId), null, cards[0] ?? null);
    await expectStoredRefusal(s, s.assignee.token, cards[1] ?? '', member, 'FORBIDDEN', 403);
  });
});

/**
 * Runs `change` in a transaction that holds the organization row FOR UPDATE, as a governance
 * route does, sends `command` while it is open, proves from PostgreSQL that the command waits on
 * that transaction, then commits and returns the answer: the command reads the memberships the
 * change committed, not the ones before it.
 */
async function afterLockedChange(
  s: Setup,
  change: (holder: Client) => Promise<unknown>,
  command: () => PromiseLike<Response>,
): Promise<Response> {
  const holder = await openClient();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [s.organizationId]);
    await change(holder);
    // supertest sends a request only once it is awaited or then'd.
    const answer = command().then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([(holder as unknown as { processID: number }).processID]);
    await holder.query('COMMIT');
    return await answer;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

describe('the authority read under the lock chain (System Design §4.8.3)', () => {
  it('a move waits for the deactivation of its owner, then answers 403 and stores nothing', async () => {
    const s = await setup();
    const [a = '', b = ''] = await newCards(s, 2);
    const before = await stateOf(s.boardId);
    const body = moveBody(await boardRevision(s.boardId), null, a);
    const response = await afterLockedChange(
      s,
      (holder) =>
        holder.query(
          `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
            WHERE id = $1`,
          [s.owner.workspaceEpisodeId],
        ),
      () => move(s.owner.token, b, body),
    );
    expectError(response, 'FORBIDDEN', 403);
    expect(await receiptOf(body.operationId)).toBeUndefined();
    expect(await stateOf(s.boardId)).toEqual(before);
  });

  it('a move waits for the promotion of a member to owner, then applies', async () => {
    const s = await setup();
    const [a = '', b = ''] = await newCards(s, 2);
    const body = moveBody(await boardRevision(s.boardId), null, a);
    const response = await afterLockedChange(
      s,
      (holder) =>
        holder.query(`UPDATE workspace_memberships SET role = 'OWNER' WHERE id = $1`, [
          s.assignee.workspaceEpisodeId,
        ]),
      () => move(s.assignee.token, b, body),
    );
    expectMoved(response);
    expect(await positions(s.boardId)).toEqual({ TO_DO: [b, a] });
  });
});

describe('the operation ID and the route', () => {
  it('answers a duplicate with the stored outcome and records nothing more', async () => {
    const s = await setup();
    const cards = await newCards(s, 3);
    const body = moveBody(await boardRevision(s.boardId), null, cards[0] ?? null);
    const first = expectMoved(await move(s.owner.token, cards[2] ?? '', body));
    const after = await stateOf(s.boardId);
    expect(expectMoved(await move(s.owner.token, cards[2] ?? '', body))).toEqual(first);
    expect(await stateOf(s.boardId)).toEqual(after);
    expectError(
      await move(s.owner.token, cards[2] ?? '', { ...body, nextCardId: cards[1] }),
      'OPERATION_ID_REUSED',
      409,
    );
    // A stored refusal is answered again, even once the revision would match.
    const stale = moveBody(first.boardRevision + 1, null, cards[0] ?? null);
    expectError(await move(s.owner.token, cards[1] ?? '', stale), 'ORDER_STALE', 409);
    expectMoved(
      await move(
        s.owner.token,
        cards[0] ?? '',
        moveBody(first.boardRevision, cards[1] ?? null, null),
      ),
    );
    expect(await boardRevision(s.boardId)).toBe(stale.boardRevision);
    expectError(await move(s.owner.token, cards[1] ?? '', stale), 'ORDER_STALE', 409);
  });

  it('answers an operation ID reused for another card with OPERATION_ID_REUSED', async () => {
    const s = await setup();
    const [a = '', b = '', c = ''] = await newCards(s, 3);
    const body = moveBody(await boardRevision(s.boardId), null, a);
    expectMoved(await move(s.owner.token, c, body));
    const after = await stateOf(s.boardId);
    expectError(await move(s.owner.token, b, body), 'OPERATION_ID_REUSED', 409);
    expect(await stateOf(s.boardId)).toEqual(after);
  });

  // The read check runs before the receipt, so a duplicate reaches only an actor who may still
  // read the card (System Design §4.3).
  it('answers a duplicate 403 once its actor is deactivated, not the stored outcome', async () => {
    const s = await setup();
    const [a = '', b = ''] = await newCards(s, 2);
    const body = moveBody(await boardRevision(s.boardId), null, a);
    expectMoved(await move(s.owner.token, b, body));
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      [s.owner.workspaceEpisodeId],
    );
    expectError(await move(s.owner.token, b, body), 'FORBIDDEN', 403);
  });

  it.each([
    ['body.boardRevision', { boardRevision: -1 }],
    ['body.boardRevision', { boardRevision: undefined }],
    ['body.previousCardId', { previousCardId: 'x' }],
    ['body.nextCardId', { nextCardId: undefined }],
  ])('refuses a malformed body with 400 on %s and stores nothing', async (field, fields) => {
    const s = await setup();
    const cards = await newCards(s, 2);
    const before = await stateOf(s.boardId);
    const valid = moveBody(await boardRevision(s.boardId), null, cards[0] ?? null);
    expectFields(await move(s.owner.token, cards[1] ?? '', { ...valid, ...fields }), [field]);
    expect(await receiptOf(valid.operationId)).toBeUndefined();
    expect(await stateOf(s.boardId)).toEqual(before);
  });

  it('answers an unknown card with 404, 401 without a session, 403 for an unverified account', async () => {
    const s = await setup();
    const body = moveBody(0, null, null);
    expectError(await move(s.owner.token, uuidv7(), body), 'NOT_FOUND', 404);
    const [cardId = ''] = await newCards(s, 1);
    expectError(await api().post(`/cards/${cardId}/move`).send(body), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await move(unverified.token, cardId, body), 'EMAIL_NOT_VERIFIED', 403);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });

  it('follows its row of the path table and locks every card of the column', async () => {
    const s = await setup();
    const cards = await newCards(s, 4);
    // A card of another column stays unlocked.
    await start(s, cards[3] ?? '');
    const locks: PathLock[] = [];
    const lockedCards: string[][] = [];
    useTransactionHooks({
      beforeLock: ({ label, level, table, mode }) => {
        if (label === 'card.move') locks.push({ level, table, mode });
      },
      afterLock: ({ label, level, lockedIds }) => {
        if (label === 'card.move' && level === 'card') lockedCards.push([...lockedIds]);
      },
    });
    const before = await boardRevision(s.boardId);
    expectMoved(
      await move(s.owner.token, cards[2] ?? '', moveBody(before, null, cards[0] ?? null)),
    );
    expect(locks).toEqual(CARD_PATHS['card.move'].locks);
    expect(lockedCards).toEqual([cards.slice(0, 3).sort()]);
    expect(CARD_PATHS['card.move'].advancesBoardRevision).toBe(true);
    expect(await boardRevision(s.boardId)).toBe(before + 1);
  });

  it('counts against card.write: a full limiter answers 429 and stores nothing', async () => {
    const s = await setup();
    const cards = await newCards(s, 2);
    // The owner spent two requests on the cards' creation.
    for (let count = 0; count < 598; count += 1) {
      rateLimiter().consume('card.write', s.owner.userId, 600, 3600);
    }
    const body = moveBody(await boardRevision(s.boardId), null, cards[0] ?? null);
    expectLimited(await move(s.owner.token, cards[1] ?? '', body), 3600);
    expect(await receiptOf(body.operationId)).toBeUndefined();
  });
});

it('logs IDs and codes only', async () => {
  const s = await setup();
  const cards = await newCards(s, 2);
  const [a = '', b = ''] = cards;
  const mark = logMark();
  const revision = await boardRevision(s.boardId);
  const applied = moveBody(revision, null, a);
  expectMoved(await move(s.owner.token, b, applied));
  const refused = moveBody(revision, null, a);
  expectError(await move(s.owner.token, a, refused), 'ORDER_STALE', 409);
  expect(logged('card.command', mark)).toMatchObject([
    {
      level: INFO,
      command: 'card.move',
      status: 'APPLIED',
      code: 'OK',
      cardId: b,
      operationId: applied.operationId,
      userId: s.owner.userId,
    },
    { level: WARN, command: 'card.move', status: 'REJECTED', code: 'ORDER_STALE', cardId: a },
  ]);
  expectNoSecretLogged();
});
