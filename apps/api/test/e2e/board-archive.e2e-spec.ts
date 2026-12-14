// Board archive and restore (FR-34, AC-22, ERD Q-07, V-05, V-16) through HTTP on real PostgreSQL.
// Only an effective Workspace Owner archives or restores. The eligibility (every card DONE or
// CANCELLED with a settled outcome, no open case, no active deletion request) is read under the
// board row FOR UPDATE and every card FOR SHARE, so a finalizer or a card create on the board
// waits for the archive or is seen by it: both interleavings are held with a barrier and shown
// waiting in PostgreSQL. A window is set by writing the change row, never by a faked clock.
import { boardSchema, errorEnvelopeSchema } from '@workaholyx/contracts';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { createFinalizeChangeWindowHandler } from '../../src/modules/jobs/finalize-change-window.handler';
import { waitUntilBlocked } from '../support/barrier';
import {
  commentContextRef,
  insertCard,
  insertCardDeletionRequest,
  insertComment,
  insertDisputeCase,
  insertFinishedCard,
  type OutcomeKind,
} from '../support/fixtures';
import {
  account,
  api,
  as,
  expectBoard,
  expectError,
  fixtureClient,
  INFO,
  lockWaiterPid,
  logged,
  logMark,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useBarrier,
  WARN,
  WORKSPACE_ACTOR_STATES,
  type WorkspaceActorState,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const archive = (token: string, boardId: string) => as(token).post(`/boards/${boardId}/archive`);
const restore = (token: string, boardId: string) => as(token).post(`/boards/${boardId}/restore`);

/** A workspace of its owner with an empty ACTIVE board. */
async function scene() {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const board = async (status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE'): Promise<string> => {
    const { rows } = await fixtureClient().query<{ id: string }>(
      `INSERT INTO boards (id, workspace_id, name, status, archived_at, archived_by_user_id,
                           created_by_user_id, updated_at)
       VALUES ($1, $2, $3, $4::board_status, $5, $6, $7, now()) RETURNING id`,
      [
        uuidv7(),
        workspaceId,
        uniqueBoardName(),
        status,
        status === 'ARCHIVED' ? new Date() : null,
        status === 'ARCHIVED' ? owner.userId : null,
        owner.userId,
      ],
    );
    return rows[0]?.id ?? '';
  };
  const finished = (
    boardId: string,
    outcome: OutcomeKind = 'FINAL',
    status: 'DONE' | 'CANCELLED' = 'CANCELLED',
  ) =>
    insertFinishedCard(fixtureClient(), {
      boardId,
      workspaceId,
      userId: owner.userId,
      status,
      outcome,
    });
  const unfinished = (boardId: string, status: 'TO_DO' | 'IN_PROGRESS' | 'IN_REVIEW') =>
    insertCard(fixtureClient(), {
      boardId,
      workspaceId,
      status,
      createdByUserId: owner.userId,
      assigneeUserId: owner.userId,
    });
  return { organizationId, workspaceId, owner, board, finished, unfinished };
}

/** Every column of the board row, timestamps with their microseconds. */
async function storedBoard(boardId: string): Promise<Record<string, unknown>> {
  const [found] = await testDb().prisma.$queryRaw<{ row: Record<string, unknown> }[]>`
    SELECT to_jsonb(b) AS row FROM boards b WHERE b.id = ${boardId}::uuid`;
  if (found === undefined) throw new Error('No such board.');
  return found.row;
}

/** Every column of every card of the board, in ID order. */
async function storedCards(boardId: string): Promise<unknown[]> {
  const rows = await testDb().prisma.$queryRaw<{ row: unknown }[]>`
    SELECT to_jsonb(c) AS row FROM cards c WHERE c.board_id = ${boardId}::uuid ORDER BY c.id`;
  return rows.map(({ row }) => row);
}

const revisionOf = async (boardId: string): Promise<number> =>
  Number((await storedBoard(boardId)).board_revision);

/** An archive that is refused: 409 `BOARD_NOT_ARCHIVABLE`, and the board and its cards as they were. */
async function expectNotArchivable(token: string, boardId: string): Promise<void> {
  const before = [await storedBoard(boardId), await storedCards(boardId)];
  expectError(await archive(token, boardId), 'BOARD_NOT_ARCHIVABLE', 409);
  expect([await storedBoard(boardId), await storedCards(boardId)]).toEqual(before);
}

// Who may archive or restore (FR-34): only an effective Workspace Owner. No episode
// that reaches the workspace answers 404; a DEACTIVATED episode, a member or organization
// ownership alone 403.
const DENIED: Partial<
  Record<WorkspaceActorState, readonly [404 | 403, 'NOT_FOUND' | 'FORBIDDEN']>
> = {
  none: [404, 'NOT_FOUND'],
  'organization member': [404, 'NOT_FOUND'],
  'deactivated organization member': [404, 'NOT_FOUND'],
  'ended in workspace': [404, 'NOT_FOUND'],
  'deactivated in workspace': [403, 'FORBIDDEN'],
  'deactivated in organization': [403, 'FORBIDDEN'],
  'workspace member': [403, 'FORBIDDEN'],
  'organization owner': [403, 'FORBIDDEN'],
  'other workspace owner': [404, 'NOT_FOUND'],
};

describe('who may archive and restore', () => {
  // Four boards per caller: archive and restore, each in the state it accepts and in the state it
  // answers 409 for. A caller without authority gets the same answer on all four, so the state
  // of the board is never learned from a 409 (authority before state).
  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s as the matrix says',
    async (state) => {
      const s = await scene();
      const caller = await workspaceActorIn(s.workspaceId, s.organizationId, state);
      const active = await s.board();
      await s.finished(active);
      const archived = await s.board('ARCHIVED');
      const before = [await storedBoard(active), await storedBoard(archived)];
      const denied = DENIED[state];
      if (denied !== undefined) {
        expectError(await archive(caller.token, active), denied[1], denied[0]);
        expectError(await archive(caller.token, archived), denied[1], denied[0]);
        expectError(await restore(caller.token, archived), denied[1], denied[0]);
        expectError(await restore(caller.token, active), denied[1], denied[0]);
        expect([await storedBoard(active), await storedBoard(archived)]).toEqual(before);
        return;
      }
      expectError(await archive(caller.token, archived), 'BOARD_ARCHIVED', 409);
      expectError(await restore(caller.token, active), 'BOARD_NOT_ARCHIVED', 409);
      expect(expectBoard(await archive(caller.token, active), 200).status).toBe('ARCHIVED');
      expect(expectBoard(await restore(caller.token, archived), 200).status).toBe('ACTIVE');
    },
  );

  it('judges authority before the cards: a member of an unfinished board gets 403, not 409', async () => {
    const s = await scene();
    const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    const boardId = await s.board();
    await s.unfinished(boardId, 'TO_DO');
    expectError(await archive(member.token, boardId), 'FORBIDDEN', 403);
  });

  it('answers 404 for an unknown board and for a board of another workspace, 400 for a bad ID, 401 without a session and 403 for an unverified email', async () => {
    const s = await scene();
    const other = await ownedWorkspace();
    const foreignBoard = await insertForeignBoard(other.workspaceId, other.owner.userId);
    for (const route of [archive, restore]) {
      expectError(await route(s.owner.token, uuidv7()), 'NOT_FOUND', 404);
      expectError(await route(s.owner.token, foreignBoard), 'NOT_FOUND', 404);
      expectError(await route(s.owner.token, 'not-an-id'), 'VALIDATION_ERROR', 400);
    }
    const boardId = await s.board();
    expectError(await api().post(`/boards/${boardId}/archive`), 'UNAUTHENTICATED', 401);
    expectError(await api().post(`/boards/${boardId}/restore`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await archive(unverified.token, boardId), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await restore(unverified.token, boardId), 'EMAIL_NOT_VERIFIED', 403);
  });
});

async function insertForeignBoard(workspaceId: string, userId: string): Promise<string> {
  const { rows } = await fixtureClient().query<{ id: string }>(
    `INSERT INTO boards (id, workspace_id, name, status, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, 'ACTIVE', $4, now()) RETURNING id`,
    [uuidv7(), workspaceId, uniqueBoardName(), userId],
  );
  return rows[0]?.id ?? '';
}

describe('when a board may be archived (AC-22, V-16)', () => {
  it.each(['TO_DO', 'IN_PROGRESS', 'IN_REVIEW'] as const)(
    'refuses a board with a %s card, even beside final ones',
    async (status) => {
      const s = await scene();
      const boardId = await s.board();
      await s.finished(boardId);
      await s.unfinished(boardId, status);
      await expectNotArchivable(s.owner.token, boardId);
    },
  );

  it.each(['OPEN', 'OPEN_PAST_VERIFIED', 'OPEN_PAST_UNVERIFIED', 'UNDER_CASE'] as const)(
    'refuses a DONE and a CANCELLED card whose outcome is %s',
    async (outcome) => {
      for (const status of ['DONE', 'CANCELLED'] as const) {
        const s = await scene();
        const boardId = await s.board();
        await s.finished(boardId, outcome, status);
        await expectNotArchivable(s.owner.token, boardId);
      }
    },
  );

  it('refuses a card with an open case, though its outcome is final', async () => {
    const s = await scene();
    const boardId = await s.board();
    const { cardId } = await s.finished(boardId, 'FINAL', 'DONE');
    await insertDisputeCase(fixtureClient(), { cardId, status: 'OPEN' });
    await expectNotArchivable(s.owner.token, boardId);
  });

  it.each(['PENDING', 'PURGE_AUTHORIZED'] as const)(
    'refuses a card with a %s deletion request, though its outcome is final',
    async (status) => {
      const s = await scene();
      const boardId = await s.board();
      const { cardId } = await s.finished(boardId);
      await insertCardDeletionRequest(fixtureClient(), {
        cardId,
        status,
        purgeAuthorizedAt: status === 'PURGE_AUTHORIZED' ? new Date() : null,
      });
      await expectNotArchivable(s.owner.token, boardId);
    },
  );

  it.each([
    ['an empty board', []],
    ['a DONE card with a FINAL outcome', [['FINAL', 'DONE']]],
    ['a CANCELLED card with a FINAL outcome', [['FINAL', 'CANCELLED']]],
    ['a card whose outcome a decision RESOLVED', [['RESOLVED', 'DONE']]],
    ['a card whose outcome is a resolution change', [['RESOLUTION', 'DONE']]],
    [
      'every kind of settled card at once',
      [
        ['FINAL', 'DONE'],
        ['RESOLVED', 'CANCELLED'],
        ['RESOLUTION', 'CANCELLED'],
      ],
    ],
  ] as const)('archives %s', async (_name, cards) => {
    const s = await scene();
    const boardId = await s.board();
    for (const [outcome, status] of cards) await s.finished(boardId, outcome, status);
    // A closed case settles nothing that is still open.
    const [first] = await storedCards(boardId);
    if (first !== undefined) {
      await insertDisputeCase(fixtureClient(), {
        cardId: (first as { id: string }).id,
        status: 'CLOSED',
        closedAt: new Date(),
      });
    }
    const cardsBefore = await storedCards(boardId);
    const revision = await revisionOf(boardId);

    const board = expectBoard(await archive(s.owner.token, boardId), 200);

    expect(boardSchema.parse(board)).toMatchObject({
      id: boardId,
      status: 'ARCHIVED',
      boardRevision: revision + 1,
    });
    expect(board.archivedAt).not.toBeNull();
    expect(await storedBoard(boardId)).toMatchObject({
      status: 'ARCHIVED',
      archived_by_user_id: s.owner.userId,
      board_revision: revision + 1,
    });
    expect(await storedCards(boardId)).toEqual(cardsBefore);
  });

  it('answers a second archive 409 BOARD_ARCHIVED and a restore of an active board 409 BOARD_NOT_ARCHIVED, writing nothing', async () => {
    const s = await scene();
    const boardId = await s.board();
    const activeBefore = await storedBoard(boardId);
    expectError(await restore(s.owner.token, boardId), 'BOARD_NOT_ARCHIVED', 409);
    expect(await storedBoard(boardId)).toEqual(activeBefore);

    expectBoard(await archive(s.owner.token, boardId), 200);
    const archivedBefore = await storedBoard(boardId);
    expectError(await archive(s.owner.token, boardId), 'BOARD_ARCHIVED', 409);
    expect(await storedBoard(boardId)).toEqual(archivedBefore);
  });
});

describe('restore (FR-34)', () => {
  it('makes the board active without reopening a card, and a new card can be created', async () => {
    const s = await scene();
    const boardId = await s.board();
    await s.finished(boardId, 'FINAL', 'DONE');
    await s.finished(boardId, 'RESOLVED', 'CANCELLED');
    const assignee = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      s.workspaceId,
    ]);
    expectBoard(await archive(s.owner.token, boardId), 200);
    const cardsArchived = await storedCards(boardId);
    const revision = await revisionOf(boardId);

    const board = expectBoard(await restore(s.owner.token, boardId), 200);

    expect(board).toMatchObject({
      id: boardId,
      status: 'ACTIVE',
      archivedAt: null,
      boardRevision: revision + 1,
    });
    expect(await storedBoard(boardId)).toMatchObject({
      status: 'ACTIVE',
      archived_at: null,
      archived_by_user_id: null,
      board_revision: revision + 1,
    });
    expect(await storedCards(boardId)).toEqual(cardsArchived);
    const created = await as(s.owner.token)
      .post(`/boards/${boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        assigneeUserId: assignee.userId,
      });
    expect(created.status).toBe(200);
  });

  it('lets the board be archived again after a restore', async () => {
    const s = await scene();
    const boardId = await s.board();
    expectBoard(await archive(s.owner.token, boardId), 200);
    expectBoard(await restore(s.owner.token, boardId), 200);
    expect(expectBoard(await archive(s.owner.token, boardId), 200).boardRevision).toBe(3);
  });
});

describe('while the board is archived (FR-34)', () => {
  it('keeps every read and refuses every content change, comments included', async () => {
    const s = await scene();
    const boardId = await s.board();
    const { cardId } = await s.finished(boardId, 'FINAL', 'DONE');
    const comment = await insertComment(fixtureClient(), {
      cardId,
      authorUserId: s.owner.userId,
      body: recordSecret(`Comment ${uuidv7()}`),
    });
    const assignee = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    expectBoard(await archive(s.owner.token, boardId), 200);
    const before = [await storedBoard(boardId), await storedCards(boardId)];

    for (const path of [
      `/boards/${boardId}`,
      `/boards/${boardId}/revision`,
      `/cards/${cardId}`,
      `/cards/${cardId}/changes`,
      `/cards/${cardId}/comments`,
      `/comments/${comment.commentId}/versions`,
    ]) {
      expect([path, (await as(s.owner.token).get(path)).status]).toEqual([path, 200]);
    }

    const contextRef = await commentContextRef(fixtureClient(), s.owner.userId, comment.commentId);
    expectError(
      await as(s.owner.token)
        .post(`/boards/${boardId}/cards`)
        .send({ operationId: uuidv7(), title: 'New', assigneeUserId: assignee.userId }),
      'BOARD_ARCHIVED',
      409,
    );
    expectError(
      await as(s.owner.token)
        .post(`/cards/${cardId}/comments`)
        .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) }),
      'BOARD_ARCHIVED',
      409,
    );
    expectError(
      await as(s.owner.token)
        .patch(`/comments/${comment.commentId}`)
        .send({
          operationId: uuidv7(),
          expectedVersionNo: 1,
          body: recordSecret(`Edited ${uuidv7()}`),
          contextRef,
        }),
      'BOARD_ARCHIVED',
      409,
    );
    expectError(
      await as(s.owner.token)
        .post(`/comments/${comment.commentId}/delete`)
        .send({ operationId: uuidv7(), expectedVersionNo: 1, contextRef }),
      'BOARD_ARCHIVED',
      409,
    );
    expectError(
      await as(s.owner.token).patch(`/boards/${boardId}`).send({ name: uniqueBoardName() }),
      'BOARD_ARCHIVED',
      409,
    );
    expect([await storedBoard(boardId), await storedCards(boardId)]).toEqual(before);
  });
});

describe('the board row serializes the archive with a finalizer and a card create (V-05)', () => {
  const finalize = (changeId: string, cardId: string) =>
    createFinalizeChangeWindowHandler({ prisma: testDb().prisma })({
      id: uuidv7(),
      type: 'FINALIZE_CHANGE_WINDOW',
      payload: { changeId, cardId },
      attempts: 1,
      maxAttempts: 8,
    });

  it('waits for a finalizer that holds the board, then sees the card final', async () => {
    const s = await scene();
    const boardId = await s.board();
    // The window has closed and the anchor is verified: only the finalizer's run is missing.
    const { cardId, outcomeChangeId } = await s.finished(boardId, 'OPEN_PAST_VERIFIED', 'DONE');
    await expectNotArchivable(s.owner.token, boardId);
    const revision = await revisionOf(boardId);

    const barrier = useBarrier();
    const held = barrier.checkpoint('finalizer before COMMIT', 'beforeCommit', {
      label: 'job.FINALIZE_CHANGE_WINDOW',
    });
    const finalizing = finalize(outcomeChangeId, cardId);
    await held.reached;
    const archiving = archive(s.owner.token, boardId).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    // Nothing of the archive has been written while it waits.
    expect(await storedBoard(boardId)).toMatchObject({ status: 'ACTIVE' });
    held.release();

    expect(await finalizing).toEqual({ outcome: 'succeeded' });
    expect(expectBoard(await archiving, 200).status).toBe('ARCHIVED');
    // The finalizer moved the revision for the outcome, the archive once more.
    expect(await revisionOf(boardId)).toBe(revision + 2);
  });

  it('holds a card create behind the archive, which then refuses it with BOARD_ARCHIVED', async () => {
    const s = await scene();
    const boardId = await s.board();
    await s.finished(boardId);
    const assignee = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    // Without a reviewer requirement the create would succeed, so the archive is what refuses it.
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      s.workspaceId,
    ]);

    const barrier = useBarrier();
    const held = barrier.checkpoint('archive before COMMIT', 'beforeCommit', {
      label: 'board.archive',
    });
    const archiving = archive(s.owner.token, boardId).then((response) => response);
    await held.reached;
    const creating = as(s.owner.token)
      .post(`/boards/${boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        assigneeUserId: assignee.userId,
      })
      .then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    held.release();

    expect(expectBoard(await archiving, 200).status).toBe('ARCHIVED');
    expectError(await creating, 'BOARD_ARCHIVED', 409);
    expect(await storedCards(boardId)).toHaveLength(1);
  });
});

describe('a card create in flight when the archive starts (V-05)', () => {
  it('is waited for, and its new card then blocks the archive', async () => {
    const s = await scene();
    const boardId = await s.board();
    await s.finished(boardId);
    const assignee = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      s.workspaceId,
    ]);

    const barrier = useBarrier();
    const held = barrier.checkpoint('card create before COMMIT', 'beforeCommit', {
      label: 'card.create',
    });
    const creating = as(s.owner.token)
      .post(`/boards/${boardId}/cards`)
      .send({
        operationId: uuidv7(),
        title: recordSecret(`Card ${uuidv7()}`),
        assigneeUserId: assignee.userId,
      })
      .then((response) => response);
    await held.reached;
    const archiving = archive(s.owner.token, boardId).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    held.release();

    expect((await creating).status).toBe(200);
    // The eligibility was read after the create committed: the new card is a TO_DO card.
    expectError(await archiving, 'BOARD_NOT_ARCHIVABLE', 409);
    expect(await storedBoard(boardId)).toMatchObject({ status: 'ACTIVE' });
  });
});

describe('the log', () => {
  it('writes one line per attempt with IDs and an outcome code, never a name or a text', async () => {
    const s = await scene();
    const boardId = await s.board();
    await s.unfinished(boardId, 'TO_DO');
    const mark = logMark();
    expectError(await restore(s.owner.token, boardId), 'BOARD_NOT_ARCHIVED', 409);
    expectError(await archive(s.owner.token, boardId), 'BOARD_NOT_ARCHIVABLE', 409);
    const empty = await s.board();
    expectBoard(await archive(s.owner.token, empty), 200);
    expectBoard(await restore(s.owner.token, empty), 200);

    const target = {
      userId: s.owner.userId,
      organizationId: s.organizationId,
      workspaceId: s.workspaceId,
    };
    expect(logged('board.restore', mark)).toEqual([
      expect.objectContaining({ ...target, boardId, level: WARN, outcome: 'BOARD_NOT_ARCHIVED' }),
      expect.objectContaining({ ...target, boardId: empty, level: INFO, outcome: 'OK' }),
    ]);
    expect(logged('board.archive', mark)).toEqual([
      expect.objectContaining({ ...target, boardId, level: WARN, outcome: 'BOARD_NOT_ARCHIVABLE' }),
      expect.objectContaining({ ...target, boardId: empty, level: INFO, outcome: 'OK' }),
    ]);
    const fields = [...logged('board.archive', mark), ...logged('board.restore', mark)].flatMap(
      (line) => Object.keys(line),
    );
    expect(new Set(fields)).toEqual(
      new Set([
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
      ]),
    );
  });
});

// A board refused its archive is the same answer to the schema as any other: the error body names
// nothing of the cards.
it('answers BOARD_NOT_ARCHIVABLE with the fixed message and no detail', async () => {
  const s = await scene();
  const boardId = await s.board();
  await s.unfinished(boardId, 'TO_DO');
  const response = await archive(s.owner.token, boardId);
  expectError(response, 'BOARD_NOT_ARCHIVABLE', 409);
  expect(errorEnvelopeSchema.parse(response.body).errors[0]?.message).toBe(
    'Board has cards that are not final',
  );
});
