// The signals of B9.2 on real PostgreSQL and real Socket.IO clients (ADR-0006, System Design §4.7):
// which commands send which `invalidate` after COMMIT, to whom, that a duplicate, a refusal and a
// rollback send nothing, that a failing send never changes the answer, and the revision probe.
// "Nothing arrived" is shown by a marker sent through the socket's own room afterwards: Socket.IO
// delivers to one connection in the order sent, so whatever was sent before the marker is already
// in `got` when the marker arrives. There are no sleeps.
import type { InvalidateSignal } from '@workaholyx/contracts';
import { invalidateSignalSchema } from '@workaholyx/contracts';
import type { Socket } from 'socket.io-client';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ownRoom } from '../../src/modules/realtime/socket-handshake';
import { cardContextRef, commentContextRef, insertBoard } from '../support/fixtures';
import {
  WORKSPACE_ACTOR_STATES,
  api,
  as,
  expectError,
  expectFields,
  fixtureClient,
  logMark,
  logged,
  ownedOrganization,
  ownedWorkspace,
  rateLimiter,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useTransactionHooks,
  verifiedAccount,
  workspaceActorIn,
  workspaceIn,
  account,
} from '../support/governance-app';
import { ask, closeSockets, connectSocket, realtime } from '../support/sockets';

jest.setTimeout(60_000);

setupGovernanceApp();
afterEach(closeSockets);

const dataOf = (body: unknown): Record<string, unknown> =>
  (body as { data: Record<string, unknown> }).data;

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision ?? -1);
}

/** A workspace with an owner, the card's assignee and reviewer, and a reader who is neither. */
async function scene(reviewRequired = true) {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await fixtureClient().query('UPDATE workspaces SET review_required = $2 WHERE id = $1', [
    workspaceId,
    reviewRequired,
  ]);
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [owner.workspaceEpisodeId],
  );
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  const member = () => workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const assignee = await member();
  const reviewer = await member();
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [reviewer.workspaceEpisodeId],
  );
  const reader = await member();
  const createBody = () => ({
    operationId: uuidv7(),
    title: recordSecret(`Card ${uuidv7()}`),
    assigneeUserId: assignee.userId,
    ...(reviewRequired ? { reviewerUserId: reviewer.userId } : {}),
  });
  const create = async (): Promise<string> => {
    const response = await as(owner.token).post(`/boards/${boardId}/cards`).send(createBody());
    expect(response.status).toBe(200);
    return String(dataOf(response.body).cardId);
  };
  return {
    organizationId,
    workspaceId,
    boardId,
    owner,
    assignee,
    reviewer,
    reader,
    create,
    createBody,
  };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const command = async (
  actor: { token: string; userId: string },
  cardId: string,
  name: string,
  expectedVersion: number,
  body: Record<string, unknown> = {},
  operationId = uuidv7(),
) =>
  as(actor.token)
    .post(`/cards/${cardId}/${name}`)
    .send({
      operationId,
      expectedVersion,
      // The token must name the sender and the version the body is based on.
      contextRef: await cardContextRef(fixtureClient(), actor.userId, cardId, {
        version: expectedVersion,
      }),
      ...body,
    });

/** A client that records the `invalidate` signals it receives. */
interface Listener {
  readonly socket: Socket;
  readonly userId: string;
  readonly got: InvalidateSignal[];
}

async function listen(
  who: { token: string; userId: string },
  rooms: readonly { scope: 'workspace' | 'board' | 'card'; id: string }[] = [],
): Promise<Listener> {
  const socket = await connectSocket({ token: who.token });
  const got: InvalidateSignal[] = [];
  socket.on('invalidate', (signal: InvalidateSignal) => got.push(signal));
  for (const room of rooms) expect(await ask(socket, 'subscribe', room)).toEqual({ ok: true });
  return { socket, userId: who.userId, got };
}

/** What reached the listener before a marker sent through its own room; empties `got`. */
async function received(listener: Listener): Promise<InvalidateSignal[]> {
  const marker = uuidv7();
  const arrived = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('The marker did not arrive.'));
    }, 5_000);
    const onMarker = (payload: { marker: string }): void => {
      if (payload.marker !== marker) return;
      clearTimeout(timer);
      listener.socket.off('flush', onMarker);
      resolve();
    };
    listener.socket.on('flush', onMarker);
  });
  realtime().server.to(ownRoom(listener.userId)).emit('flush', { marker });
  await arrived;
  const signals = listener.got.splice(0);
  for (const signal of signals) invalidateSignalSchema.parse(signal);
  return signals;
}

const sorted = (signals: readonly InvalidateSignal[]): InvalidateSignal[] =>
  [...signals].sort((a, b) => `${a.scope}${a.id}`.localeCompare(`${b.scope}${b.id}`));
const board = (id: string, boardRevision: number): InvalidateSignal => ({
  scope: 'board',
  id,
  boardRevision,
});
const card = (id: string): InvalidateSignal => ({ scope: 'card', id, boardRevision: null });
const badge = (id: string): InvalidateSignal => ({
  scope: 'notifications',
  id,
  boardRevision: null,
});

/** A reader of the workspace listening to its board, workspace and one card. */
async function watch(s: Scene, cardId?: string): Promise<Listener> {
  const rooms: { scope: 'workspace' | 'board' | 'card'; id: string }[] = [
    { scope: 'workspace', id: s.workspaceId },
    { scope: 'board', id: s.boardId },
  ];
  if (cardId !== undefined) rooms.push({ scope: 'card', id: cardId });
  return listen(s.reader, rooms);
}

/** The card after `steps` of the workflow, and the version it is at. */
async function cardAt(
  s: Scene,
  steps: readonly ('start' | 'submit' | 'begin-review')[],
): Promise<{ cardId: string; version: number }> {
  const cardId = await s.create();
  let version = 0;
  for (const step of steps) {
    const actor = step === 'begin-review' ? s.reviewer : s.assignee;
    const body = step === 'submit' ? { workSummary: recordSecret(`Summary ${uuidv7()}`) } : {};
    const response = await command(actor, cardId, step, version, body);
    expect(response.status).toBe(200);
    version = Number(dataOf(response.body).version);
  }
  return { cardId, version };
}

interface Action {
  readonly name: string;
  readonly steps: readonly ('start' | 'submit' | 'begin-review')[];
  /** Whether the command moves the board: a comment is not on the board. */
  readonly onBoard?: false;
  /** Runs the command on the card; returns the response. */
  readonly act: (s: Scene, cardId: string, version: number) => PromiseLike<{ status: number }>;
}

const ACTIONS: readonly Action[] = [
  { name: 'card.start', steps: [], act: (s, id, v) => command(s.assignee, id, 'start', v) },
  {
    name: 'card.submit',
    steps: ['start'],
    act: (s, id, v) =>
      command(s.assignee, id, 'submit', v, {
        workSummary: recordSecret(`Summary ${uuidv7()}`),
      }),
  },
  {
    name: 'card.begin-review',
    steps: ['start', 'submit'],
    act: (s, id, v) => command(s.reviewer, id, 'begin-review', v),
  },
  {
    name: 'card.request-revision',
    steps: ['start', 'submit', 'begin-review'],
    act: (s, id, v) =>
      command(s.reviewer, id, 'request-revision', v, {
        reason: recordSecret(`Reason ${uuidv7()}`),
      }),
  },
  {
    name: 'card.approve',
    steps: ['start', 'submit', 'begin-review'],
    act: (s, id, v) => command(s.reviewer, id, 'approve', v),
  },
  {
    name: 'card.cancel',
    steps: [],
    act: (s, id, v) =>
      command(s.owner, id, 'cancel', v, { reason: recordSecret(`Reason ${uuidv7()}`) }),
  },
  {
    name: 'card.edit-metadata',
    steps: [],
    act: async (s, id, v) =>
      as(s.owner.token)
        .patch(`/cards/${id}`)
        .send({
          operationId: uuidv7(),
          expectedVersion: v,
          contextRef: await cardContextRef(fixtureClient(), s.owner.userId, id, { version: v }),
          priority: 'HIGH',
        }),
  },
  {
    name: 'card.edit-metadata (description only: the revision stays)',
    steps: [],
    act: async (s, id, v) =>
      as(s.owner.token)
        .patch(`/cards/${id}`)
        .send({
          operationId: uuidv7(),
          expectedVersion: v,
          contextRef: await cardContextRef(fixtureClient(), s.owner.userId, id, { version: v }),
          description: recordSecret('Words'),
        }),
  },
  {
    name: 'comment.create',
    onBoard: false,
    steps: [],
    act: (s, id) =>
      as(s.assignee.token)
        .post(`/cards/${id}/comments`)
        .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) }),
  },
];

describe('the signals of a command that applied', () => {
  it.each(ACTIONS)(
    '$name signals the board with its committed revision and the card, and nothing else',
    async ({ steps, act, onBoard }) => {
      const s = await scene();
      const { cardId, version } = await cardAt(s, steps);
      const reader = await watch(s, cardId);
      await received(reader);

      const response = await act(s, cardId, version);
      expect(response.status).toBe(200);

      const revision = await boardRevision(s.boardId);
      const signals = await received(reader);
      const expected =
        onBoard === false ? [card(cardId)] : [board(s.boardId, revision), card(cardId)];
      expect(sorted(signals)).toEqual(sorted(expected));
    },
  );

  it('signals the new revision of the board for a created card, which has no subscriber yet', async () => {
    const s = await scene();
    const reader = await watch(s);
    await received(reader);
    const before = await boardRevision(s.boardId);

    const cardId = await s.create();

    expect(await boardRevision(s.boardId)).toBe(before + 1);
    expect(await received(reader)).toEqual([board(s.boardId, before + 1)]);
    expect(cardId).toBeTruthy();
  });

  it('signals the board and the card of a move with the revision the move committed', async () => {
    const s = await scene();
    const first = await s.create();
    await s.create();
    const last = await s.create();
    const revision = await boardRevision(s.boardId);
    const reader = await watch(s, last);
    await received(reader);

    const response = await as(s.owner.token).post(`/cards/${last}/move`).send({
      operationId: uuidv7(),
      boardRevision: revision,
      previousCardId: null,
      nextCardId: first,
    });

    expect(response.status).toBe(200);
    expect(sorted(await received(reader))).toEqual(
      sorted([board(s.boardId, revision + 1), card(last)]),
    );
  });

  it('signals the card of a comment edit and delete, and no one else', async () => {
    const s = await scene();
    const cardId = await s.create();
    const created = await as(s.assignee.token)
      .post(`/cards/${cardId}/comments`)
      .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
    const commentId = String(dataOf(created.body).commentId);
    const reader = await watch(s, cardId);
    await received(reader);

    const edited = await as(s.assignee.token)
      .patch(`/comments/${commentId}`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: await commentContextRef(fixtureClient(), s.assignee.userId, commentId, {
          version: 1,
        }),
        body: recordSecret(`Comment ${uuidv7()}`),
      });
    expect(edited.status).toBe(200);
    expect(await received(reader)).toEqual([card(cardId)]);

    const deleted = await as(s.assignee.token)
      .post(`/comments/${commentId}/delete`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 2,
        contextRef: await commentContextRef(fixtureClient(), s.assignee.userId, commentId, {
          version: 2,
        }),
      });
    expect(deleted.status).toBe(200);
    expect(await received(reader)).toEqual([card(cardId)]);
  });

  it('signals the board of a rename at the revision it has, and its workspace; a rename that changes nothing sends nothing', async () => {
    const s = await scene();
    const reader = await watch(s);
    await received(reader);
    const revision = await boardRevision(s.boardId);
    const name = uniqueBoardName();

    expect((await as(s.owner.token).patch(`/boards/${s.boardId}`).send({ name })).status).toBe(200);
    expect(sorted(await received(reader))).toEqual(
      sorted([
        board(s.boardId, revision),
        { scope: 'workspace', id: s.workspaceId, boardRevision: null },
      ]),
    );

    expect((await as(s.owner.token).patch(`/boards/${s.boardId}`).send({ name })).status).toBe(200);
    expect(await received(reader)).toEqual([]);
  });

  it('signals the workspace of a new board, whose own room nobody holds yet', async () => {
    const s = await scene();
    const reader = await watch(s);
    await received(reader);

    const created = await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/boards`)
      .send({ name: uniqueBoardName() });

    expect(created.status).toBe(201);
    expect(await received(reader)).toEqual([
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
    ]);
  });
});

describe('the signals of the paths a command table cannot tell apart', () => {
  it('card.complete signals the board with its revision and the card, and no badge', async () => {
    const s = await scene(false);
    const { cardId, version } = await cardAt(s, ['start']);
    const reader = await watch(s, cardId);
    await received(reader);

    const response = await command(s.assignee, cardId, 'complete', version, {
      workSummary: recordSecret(`Summary ${uuidv7()}`),
    });

    expect(response.status).toBe(200);
    const revision = await boardRevision(s.boardId);
    expect(sorted(await received(reader))).toEqual(
      sorted([board(s.boardId, revision), card(cardId)]),
    );
  });

  it('card.replace-assignment signals the board, the card and only the new holder', async () => {
    const s = await scene();
    const cardId = await s.create();
    const next = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    const reader = await watch(s, cardId);
    const holder = await listen(next);
    const previous = await listen(s.assignee);
    await Promise.all([received(reader), received(holder), received(previous)]);
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
        WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );

    const response = await command(s.owner, cardId, 'replace-assignment', 0, {
      role: 'ASSIGNEE',
      newUserId: next.userId,
    });

    expect(response.status).toBe(200);
    const revision = await boardRevision(s.boardId);
    expect(sorted(await received(reader))).toEqual(
      sorted([board(s.boardId, revision), card(cardId)]),
    );
    expect(await received(holder)).toEqual([badge(next.userId)]);
    expect(await received(previous)).toEqual([]);
  });

  /** Uploads a file to the card without finalizing it; returns the upload attempt's ID. */
  async function uploaded(s: Scene, cardId: string): Promise<string> {
    const upload = await as(s.assignee.token)
      .post(`/cards/${cardId}/upload-attempts`)
      .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('Signal notes\n'));
    expect(upload.status).toBe(200);
    return String(dataOf(upload.body).uploadAttemptId);
  }

  it('attachment.finalize and attachment.remove signal the card only', async () => {
    const s = await scene();
    const cardId = await s.create();
    const attachmentId = await uploaded(s, cardId);
    const reader = await watch(s, cardId);
    await received(reader);

    const added = await as(s.assignee.token)
      .post(`/cards/${cardId}/attachments`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, cardId, {
          version: 0,
        }),
        uploadAttemptId: attachmentId,
      });
    expect(added.status).toBe(200);
    expect(await received(reader)).toEqual([card(cardId)]);

    const removed = await as(s.assignee.token)
      .post(`/attachments/${attachmentId}/remove`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 1,
        contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, cardId, {
          version: 1,
        }),
      });
    expect(removed.status).toBe(200);
    expect(await received(reader)).toEqual([card(cardId)]);
  });
});

describe('the badge signal', () => {
  it('tells each person who was notified, and never the actor', async () => {
    const s = await scene();
    const { cardId, version } = await cardAt(s, ['start']);
    const reviewer = await listen(s.reviewer);
    const assignee = await listen(s.assignee);
    const reader = await listen(s.reader);
    await Promise.all([received(reviewer), received(assignee), received(reader)]);

    const response = await command(s.assignee, cardId, 'submit', version, {
      workSummary: recordSecret(`Summary ${uuidv7()}`),
    });
    expect(response.status).toBe(200);

    // The reviewer is told (FR-25); the assignee is the actor; the reader is neither.
    expect(await received(reviewer)).toEqual([badge(s.reviewer.userId)]);
    expect(await received(assignee)).toEqual([]);
    expect(await received(reader)).toEqual([]);
  });

  it('tells the person a card is assigned to when it is created, not its creator', async () => {
    const s = await scene();
    const assignee = await listen(s.assignee);
    const reviewer = await listen(s.reviewer);
    const owner = await listen(s.owner);
    await Promise.all([received(assignee), received(reviewer), received(owner)]);

    await s.create();

    expect(await received(assignee)).toEqual([badge(s.assignee.userId)]);
    expect(await received(reviewer)).toEqual([badge(s.reviewer.userId)]);
    expect(await received(owner)).toEqual([]);
  });

  it('does not tell the actor even when the actor holds a role on the card', async () => {
    const s = await scene();
    const owner = await listen(s.owner);
    const reviewer = await listen(s.reviewer);
    await Promise.all([received(owner), received(reviewer)]);

    // The owner names themselves assignee: the only other person told is the reviewer.
    const response = await as(s.owner.token)
      .post(`/boards/${s.boardId}/cards`)
      .send({ ...s.createBody(), assigneeUserId: s.owner.userId });

    expect(response.status).toBe(200);
    expect(await received(owner)).toEqual([]);
    expect(await received(reviewer)).toEqual([badge(s.reviewer.userId)]);
  });

  it('does not tell a person who can no longer read the card, and keeps their notification', async () => {
    const s = await scene();
    const cardId = await s.create();
    const assignee = await listen(s.assignee);
    const reviewer = await listen(s.reviewer);
    await Promise.all([received(assignee), received(reviewer)]);
    // The assignee leaves the workspace: the card is on hold and its owner may still cancel it.
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
        WHERE id = $1`,
      [s.assignee.workspaceEpisodeId],
    );

    const response = await command(s.owner, cardId, 'cancel', 0, {
      reason: recordSecret(`Reason ${uuidv7()}`),
    });

    expect(response.status).toBe(200);
    expect(await received(reviewer)).toEqual([badge(s.reviewer.userId)]);
    expect(await received(assignee)).toEqual([]);
    const [kept] = await testDb().prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications
       WHERE recipient_user_id = ${s.assignee.userId}::uuid AND event_type = 'CARD_CANCELLED'`;
    expect(kept?.n).toBe(1);
  });

  it('tells the caller once when a notification is first read, and not again', async () => {
    const s = await scene();
    await cardAt(s, []);
    const assignee = await listen(s.assignee);
    const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM notifications WHERE recipient_user_id = ${s.assignee.userId}::uuid LIMIT 1`;
    if (row === undefined) throw new Error('The creation notified the assignee.');
    await received(assignee);

    const first = await as(s.assignee.token).post(`/notifications/${row.id}/read`);
    expect(first.status).toBe(200);
    expect(await received(assignee)).toEqual([badge(s.assignee.userId)]);

    const again = await as(s.assignee.token).post(`/notifications/${row.id}/read`);
    expect(again.status).toBe(200);
    expect(await received(assignee)).toEqual([]);
  });
});

describe('what sends nothing', () => {
  it('a duplicate operation signals once', async () => {
    const s = await scene();
    const cardId = await s.create();
    const reader = await watch(s, cardId);
    await received(reader);
    const operationId = uuidv7();
    // A repeat is the same request byte for byte, so the token is issued once.
    const body = {
      contextRef: await cardContextRef(fixtureClient(), s.assignee.userId, cardId, { version: 0 }),
    };

    const first = await command(s.assignee, cardId, 'start', 0, body, operationId);
    const second = await command(s.assignee, cardId, 'start', 0, body, operationId);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await received(reader)).toHaveLength(2);
  });

  it('a stored refusal signals nothing', async () => {
    const s = await scene();
    const cardId = await s.create();
    const reader = await watch(s, cardId);
    await received(reader);
    const revision = await boardRevision(s.boardId);

    // A card in To Do cannot be submitted.
    const response = await command(s.assignee, cardId, 'submit', 0, {
      workSummary: recordSecret(`Summary ${uuidv7()}`),
    });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await boardRevision(s.boardId)).toBe(revision);
    expect(await received(reader)).toEqual([]);
  });

  it('a request that is refused before it is stored signals nothing', async () => {
    const s = await scene();
    const cardId = await s.create();
    const reader = await watch(s, cardId);
    await received(reader);
    const outsider = await verifiedAccount();

    const response = await command(outsider, cardId, 'start', 0);

    expect(response.status).toBe(404);
    expect(await received(reader)).toEqual([]);
  });

  it('a transaction that rolls back after its writes signals nothing', async () => {
    const s = await scene();
    const cardId = await s.create();
    const reader = await watch(s, cardId);
    await received(reader);
    const revision = await boardRevision(s.boardId);
    useTransactionHooks({
      beforeCommit: () => {
        throw new Error('The commit is refused for this test.');
      },
    });

    const response = await command(s.assignee, cardId, 'start', 0);

    expect(response.status).toBe(500);
    expect(await boardRevision(s.boardId)).toBe(revision);
    expect(await received(reader)).toEqual([]);
  });
});

describe('a send that fails', () => {
  it('leaves the answer and the committed state as they were and writes one log line', async () => {
    const s = await scene();
    const cardId = await s.create();
    const reader = await watch(s, cardId);
    await received(reader);
    const revision = await boardRevision(s.boardId);
    const send = jest.spyOn(realtime().server, 'to').mockImplementation(() => {
      throw new Error('The adapter is down.');
    });
    const mark = logMark();

    const response = await command(s.assignee, cardId, 'start', 0);
    send.mockRestore();

    expect(response.status).toBe(200);
    expect(await boardRevision(s.boardId)).toBe(revision + 1);
    const lines = logged('realtime.publish_failed', mark);
    expect(lines).toHaveLength(1);
    // 50 is pino's error level.
    expect(lines[0]).toMatchObject({ level: 50 });
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(
      expect.arrayContaining(['event', 'scopes', 'error']),
    );
    expect(lines[0]?.scopes).toEqual(expect.arrayContaining(['board', 'card']));
    // Nothing of the card or the error's own words reaches the line.
    expect(JSON.stringify(lines[0])).not.toContain('The adapter is down');
    expect(await received(reader)).toEqual([]);
  });
});

describe('GET /boards/:boardId/revision', () => {
  const probe = (token: string, boardId: string) => as(token).get(`/boards/${boardId}/revision`);

  it('answers the revision the summary shows, inside the envelope', async () => {
    const s = await scene();
    await s.create();
    await s.create();

    const response = await probe(s.reader.token, s.boardId);
    const summary = await as(s.reader.token).get(`/boards/${s.boardId}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      data: { boardId: s.boardId, boardRevision: 2 },
      errors: null,
      code: 'OK',
      status: 200,
    });
    expect(dataOf(response.body).boardRevision).toBe(
      (dataOf(summary.body).board as { boardRevision: number }).boardRevision,
    );
  });

  it.each(WORKSPACE_ACTOR_STATES)(
    'answers a caller who is %s exactly as the board read does',
    async (state) => {
      const { owner, organization } = await ownedOrganization();
      const workspaceId = await workspaceIn(organization.id, owner.userId);
      const boardId = await insertBoard(fixtureClient(), {
        workspaceId,
        createdByUserId: owner.userId,
        name: uniqueBoardName(),
      });
      const caller = await workspaceActorIn(workspaceId, organization.id, state);

      const read = await as(caller.token).get(`/boards/${boardId}`);
      const response = await probe(caller.token, boardId);

      expect(response.status).toBe(read.status);
      if (read.status === 200) {
        expect(dataOf(response.body)).toEqual({ boardId, boardRevision: 0 });
      } else {
        expect((response.body as { code: string }).code).toBe((read.body as { code: string }).code);
      }
    },
  );

  it('answers 404 for an unknown board, 400 with the field path for a malformed ID, 401 and 403', async () => {
    const s = await scene();
    expectError(await probe(s.owner.token, uuidv7()), 'NOT_FOUND', 404);
    expectFields(await probe(s.owner.token, 'not-an-id'), ['params.boardId']);
    expectError(await api().get(`/boards/${s.boardId}/revision`), 'UNAUTHENTICATED', 401);
    const unverified = await account();
    expectError(await probe(unverified.token, s.boardId), 'EMAIL_NOT_VERIFIED', 403);
  });

  it('has no rate limit: it records no limiter window', async () => {
    const s = await scene();
    const before = rateLimiter().size;

    for (let round = 0; round < 5; round += 1) {
      expect((await probe(s.reader.token, s.boardId)).status).toBe(200);
    }

    expect(rateLimiter().size).toBe(before);
  });
});
