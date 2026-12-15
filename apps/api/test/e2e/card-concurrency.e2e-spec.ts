// Card commands that meet on one board, a reorder among them, on real PostgreSQL (System Design
// §4.8.3, §9.2 V-01 and V-04). The first command is held before COMMIT by the barrier; the second is shown waiting in
// pg_stat_activity and pg_locks, never inferred from timing; then the committed state is read.
import { cardCommandResultSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { cardContextRef, insertBoard } from '../support/fixtures';
import {
  as,
  fixtureClient,
  lockWaiterPid,
  logged,
  logMark,
  ownedWorkspace,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useBarrier,
  verifierOf,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(cardCommandResultSchema);

interface Setup {
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
}

/** A board of a workspace where review is off, so a card needs an assignee only. */
async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
    workspaceId,
  ]);
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return { boardId, owner, assignee };
}

function expectResult(response: Response): { cardId: string; version: number } {
  expect(response.status).toBe(200);
  return resultEnvelope.parse(response.body).data;
}

async function newCard(s: Setup): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({ operationId: uuidv7(), title: 'Card', assigneeUserId: s.assignee.userId });
  return expectResult(response).cardId;
}

const contextRefs = new Map<string, string>();

/**
 * `body` with the card token its sender would hold: the session's own user, at the version the
 * body is based on (the server refuses a token for another version). A client that repeats an
 * operation resends the same body, token included, so the token is made once per operation, user
 * and version, so a duplicate sent while the first is held is the same request.
 */
async function withContext(token: string, cardId: string, body: object): Promise<object> {
  const { rows } = await fixtureClient().query<{ id: string }>(
    'SELECT user_id AS id FROM sessions WHERE token_verifier = $1',
    [verifierOf(token)],
  );
  const actorId = rows[0]?.id ?? uuidv7();
  const { operationId, expectedVersion } = body as {
    operationId?: unknown;
    expectedVersion?: unknown;
  };
  const version =
    typeof expectedVersion === 'number' && Number.isInteger(expectedVersion) && expectedVersion >= 0
      ? expectedVersion
      : undefined;
  const key = `${String(operationId)}|${actorId}|${cardId}|${String(version)}`;
  const contextRef =
    contextRefs.get(key) ?? (await cardContextRef(fixtureClient(), actorId, cardId, { version }));
  contextRefs.set(key, contextRef);
  return { contextRef, ...body };
}

const start = async (s: Setup, cardId: string, operationId = uuidv7()) =>
  as(s.assignee.token)
    .post(`/cards/${cardId}/start`)
    .send(await withContext(s.assignee.token, cardId, { operationId, expectedVersion: 0 }))
    .then((response) => response);

/** The statement a backend runs, to name the row it waits for. */
async function queryOf(pid: number): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ query: string }[]>`
    SELECT query FROM pg_stat_activity WHERE pid = ${pid}`;
  return row?.query ?? '';
}

describe('V-04: a duplicate of a real command meets the first one before its COMMIT', () => {
  it('waits on the lock chain, then answers the stored outcome: one change, one job, one receipt', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const barrier = useBarrier();
    const held = barrier.checkpoint('start before COMMIT', 'beforeCommit', {
      label: 'card.start',
    });
    const operationId = uuidv7();
    const first = start(s, cardId, operationId);
    await held.reached;
    const second = start(s, cardId, operationId);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.waitEventType).toBe('Lock');
    // It waits for the board row the first one holds FOR UPDATE, before reaching the receipt.
    expect(await queryOf(waiter)).toMatch(/FROM "boards"[\s\S]*FOR UPDATE/);
    held.release();

    const answers = [expectResult(await first), expectResult(await second)];
    expect(answers).toEqual([
      { cardId, version: 1 },
      { cardId, version: 1 },
    ]);
    const [counts] = await testDb().prisma.$queryRaw<
      { changes: number; jobs: number; receipts: number; version: number }[]
    >`
      SELECT (SELECT count(*)::integer FROM card_changes
               WHERE card_id = ${cardId}::uuid AND change_type = 'STARTED') AS changes,
             (SELECT count(*)::integer FROM jobs j JOIN card_changes ch
                  ON ch.id::text = j.payload ->> 'changeId'
               WHERE ch.card_id = ${cardId}::uuid AND ch.change_type = 'STARTED') AS jobs,
             (SELECT count(*)::integer FROM operation_receipts
               WHERE id = ${operationId}::uuid AND status = 'APPLIED') AS receipts,
             (SELECT version::integer FROM cards WHERE id = ${cardId}::uuid) AS version`;
    expect(counts).toEqual({ changes: 1, jobs: 1, receipts: 1, version: 1 });
  });
});

describe('V-04: a duplicate card.submit meets the first one before its COMMIT', () => {
  it('V-04: a concurrent duplicate of card.submit writes one notification', async () => {
    // Review is on: the owner is the reviewer, the assignee submits (FR-25).
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [owner.workspaceEpisodeId],
    );
    await fixtureClient().query('UPDATE workspaces SET review_required = true WHERE id = $1', [
      workspaceId,
    ]);
    const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const boardId = await insertBoard(fixtureClient(), {
      workspaceId,
      createdByUserId: owner.userId,
      name: uniqueBoardName(),
    });
    const created = await as(owner.token).post(`/boards/${boardId}/cards`).send({
      operationId: uuidv7(),
      title: 'Card',
      assigneeUserId: assignee.userId,
      reviewerUserId: owner.userId,
    });
    const cardId = expectResult(created).cardId;
    expectResult(
      await as(assignee.token)
        .post(`/cards/${cardId}/start`)
        .send(
          await withContext(assignee.token, cardId, { operationId: uuidv7(), expectedVersion: 0 }),
        ),
    );
    const submit = async (operationId: string) =>
      as(assignee.token)
        .post(`/cards/${cardId}/submit`)
        .send(
          await withContext(assignee.token, cardId, {
            operationId,
            expectedVersion: 1,
            workSummary: 'Done',
          }),
        )
        .then((response) => response);

    const barrier = useBarrier();
    const held = barrier.checkpoint('submit before COMMIT', 'beforeCommit', {
      label: 'card.submit',
    });
    const operationId = uuidv7();
    const first = submit(operationId);
    await held.reached;
    const second = submit(operationId);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.waitEventType).toBe('Lock');
    expect(await queryOf(waiter)).toMatch(/FROM "boards"[\s\S]*FOR UPDATE/);
    held.release();

    expect([expectResult(await first), expectResult(await second)]).toEqual([
      { cardId, version: 2 },
      { cardId, version: 2 },
    ]);
    const [counts] = await testDb().prisma.$queryRaw<{ changes: number; notifications: number }[]>`
      SELECT (SELECT count(*)::integer FROM card_changes
               WHERE card_id = ${cardId}::uuid AND change_type = 'SUBMITTED') AS changes,
             (SELECT count(*)::integer FROM notifications
               WHERE card_id = ${cardId}::uuid AND event_type = 'SUBMITTED_FOR_REVIEW'
                 AND recipient_user_id = ${owner.userId}::uuid) AS notifications`;
    expect(counts).toEqual({ changes: 1, notifications: 1 });
  });
});

describe('V-01: card commands on two cards of one board', () => {
  it('serialize on the board row and both commit, with no deadlock', async () => {
    const s = await setup();
    const a = await newCard(s);
    const b = await newCard(s);
    const mark = logMark();
    const barrier = useBarrier();
    const held = barrier.checkpoint('first start before COMMIT', 'beforeCommit', {
      label: 'card.start',
    });
    const first = start(s, a);
    await held.reached;
    const second = start(s, b);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.waitEventType).toBe('Lock');
    expect(await queryOf(waiter)).toMatch(/FROM "boards"[\s\S]*FOR UPDATE/);
    held.release();

    expect(expectResult(await first)).toEqual({ cardId: a, version: 1 });
    expect(expectResult(await second)).toEqual({ cardId: b, version: 1 });
    expect(logged('transaction.deadlock', mark)).toEqual([]);
    const rows = await testDb().prisma.$queryRaw<{ id: string; position: number }[]>`
      SELECT id, column_position AS position FROM cards
       WHERE board_id = ${s.boardId}::uuid AND status = 'IN_PROGRESS' ORDER BY column_position`;
    // Committed in the order the board row let them through.
    expect(rows).toEqual([
      { id: a, position: 0 },
      { id: b, position: 1 },
    ]);
    const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
      SELECT board_revision::integer AS revision FROM boards WHERE id = ${s.boardId}::uuid`;
    expect(board?.revision).toBe(4);
  });
});

describe('V-01: a reorder and a card command on one board', () => {
  // Both end the same way whichever runs first: b leaves To Do, c goes before a. The move names
  // the revision it will meet: the start held first commits one revision ahead of it.
  it.each(['card.move', 'card.start'] as const)(
    'the %s held before COMMIT makes the other wait on the board row; both commit, no deadlock',
    async (firstLabel) => {
      const s = await setup();
      const a = await newCard(s);
      const b = await newCard(s);
      const c = await newCard(s);
      const moveFirst = firstLabel === 'card.move';
      const revision = (await boardRevisionOf(s.boardId)) ?? 0;
      const moveC = () =>
        as(s.owner.token)
          .post(`/cards/${c}/move`)
          .send({
            operationId: uuidv7(),
            boardRevision: moveFirst ? revision : revision + 1,
            previousCardId: null,
            nextCardId: a,
          })
          .then((response) => response);
      const mark = logMark();
      const barrier = useBarrier();
      const held = barrier.checkpoint(`${firstLabel} before COMMIT`, 'beforeCommit', {
        label: firstLabel,
      });
      const first = moveFirst ? moveC() : start(s, b);
      await held.reached;
      const second = moveFirst ? start(s, b) : moveC();
      const waiter = await lockWaiterPid();
      const wait = await waitUntilBlocked(testDb().prisma, waiter);
      expect(wait.waitEventType).toBe('Lock');
      expect(await queryOf(waiter)).toMatch(/FROM "boards"[\s\S]*FOR UPDATE/);
      held.release();

      const [moved, started] = moveFirst
        ? [await first, await second]
        : [await second, await first];
      expect(moved.status).toBe(200);
      expect(moved.body).toMatchObject({ data: { cardId: c, boardRevision: moveFirst ? 4 : 5 } });
      expect(expectResult(started)).toEqual({ cardId: b, version: 1 });
      expect(logged('transaction.deadlock', mark)).toEqual([]);
      const rows = await testDb().prisma.$queryRaw<
        { id: string; status: string; position: number }[]
      >`
        SELECT id, status::text AS status, column_position AS position FROM cards
         WHERE board_id = ${s.boardId}::uuid ORDER BY status, column_position`;
      expect(rows).toEqual([
        { id: b, status: 'IN_PROGRESS', position: 0 },
        { id: c, status: 'TO_DO', position: 0 },
        { id: a, status: 'TO_DO', position: 1 },
      ]);
      expect(await boardRevisionOf(s.boardId)).toBe(5);
    },
  );
});

async function boardRevisionOf(boardId: string): Promise<number | undefined> {
  const [board] = await testDb().prisma.$queryRaw<{ revision: number }[]>`
    SELECT board_revision::integer AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return board?.revision;
}
