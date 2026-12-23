// Revocation (System Design §4.8.3, §8.2) on real PostgreSQL and real Socket.IO
// clients: a membership change takes the affected person's sockets out of the rooms they may no
// longer read, before the answer is sent, and the signals of the governance paths reach the
// rooms that stay. "Nothing arrived" is shown by a marker through the socket's own room, never by
// a sleep; the race of a subscribe against a removal holds the join with a gate in the test.
import type { InvalidateSignal, RealtimeScope, SubscriptionRevoked } from '@workaholyx/contracts';
import { invalidateSignalSchema } from '@workaholyx/contracts';
import type { Socket } from 'socket.io-client';
import { PrismaService } from '../../src/common/database/prisma.service';
import { RealtimePublisher } from '../../src/modules/realtime/realtime-publisher';
import { RealtimeReauthorization } from '../../src/modules/realtime/reauthorization';
import { RealtimeRevocation } from '../../src/modules/realtime/revocation';
import {
  insertBoard,
  insertCard,
  insertOrganizationMembership,
  insertWorkspaceMembership,
} from '../support/fixtures';
import {
  accept,
  actorIn,
  appGet,
  as,
  createdWorkspace,
  expectError,
  expectInvitation,
  fakeEmail,
  fixtureClient,
  logged,
  logMark,
  openClient,
  ownedOrganization,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  tokenOfInvitation,
  uniqueBoardName,
  uniqueWorkspaceName,
  verifiedAccount,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';
import { ask, closeSockets, connectSocket, deliveredTo, realtime } from '../support/sockets';

jest.setTimeout(60_000);

setupGovernanceApp();
afterEach(() => {
  closeSockets();
  jest.restoreAllMocks();
});

async function scene() {
  const base = await ownedWorkspace();
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId: base.workspaceId,
    createdByUserId: base.owner.userId,
    name: uniqueBoardName(),
  });
  const { cardId } = await insertCard(fixtureClient(), {
    boardId,
    workspaceId: base.workspaceId,
    createdByUserId: base.owner.userId,
    assigneeUserId: base.owner.userId,
    title: recordSecret('Revocation card'),
  });
  const member = await workspaceActorIn(base.workspaceId, base.organizationId, 'workspace member');
  if (member.workspaceEpisodeId === null || member.episodeId === null) {
    throw new Error('The member has no episode.');
  }
  return {
    ...base,
    boardId,
    cardId,
    member,
    memberEpisodeId: member.workspaceEpisodeId,
    memberOrganizationEpisodeId: member.episodeId,
  };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const roomsOf = (s: Scene): Record<RealtimeScope, string> => ({
  organization: s.organizationId,
  workspace: s.workspaceId,
  board: s.boardId,
  card: s.cardId,
});
const nameOf = (scope: RealtimeScope, id: string): string => `${scope}:${id}`;
const allRooms = (s: Scene): string[] =>
  Object.entries(roomsOf(s)).map(([scope, id]) => nameOf(scope as RealtimeScope, id));

interface Watched {
  readonly socket: Socket;
  readonly userId: string;
  readonly revoked: SubscriptionRevoked[];
  readonly signals: InvalidateSignal[];
}

/** A connected socket that subscribed to the scene's four rooms and records what it is sent. */
async function watch(
  who: { token: string; userId: string },
  s: Scene,
  scopes: readonly RealtimeScope[] = ['organization', 'workspace', 'board', 'card'],
  transport: 'websocket' | 'polling' = 'websocket',
): Promise<Watched> {
  const socket = await connectSocket({ token: who.token, transport });
  const revoked: SubscriptionRevoked[] = [];
  const signals: InvalidateSignal[] = [];
  socket.on('subscription.revoked', (event: SubscriptionRevoked) => revoked.push(event));
  socket.on('invalidate', (signal: InvalidateSignal) => signals.push(signal));
  const ids = roomsOf(s);
  for (const scope of scopes) {
    expect(await ask(socket, 'subscribe', { scope, id: ids[scope] })).toEqual({ ok: true });
  }
  return { socket, userId: who.userId, revoked, signals };
}

/** Everything sent to the socket before this call has arrived when it returns. */
async function flush(watched: Watched): Promise<void> {
  await deliveredTo(watched.socket, watched.userId, []);
  for (const signal of watched.signals) invalidateSignalSchema.parse(signal);
}

const revokedRooms = (watched: Watched): string[] =>
  watched.revoked.map(({ scope, id }) => nameOf(scope, id)).sort();

/** A second workspace of the scene's organization, with a board, that the owner created. */
async function secondWorkspace(s: Scene) {
  const workspaceId = await workspaceIn(s.organizationId, s.owner.userId);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: s.owner.userId,
    name: uniqueBoardName(),
  });
  return {
    workspaceId,
    boardId,
    rooms: [nameOf('workspace', workspaceId), nameOf('board', boardId)],
  };
}

/** Puts `who` in the second workspace and subscribes the socket to its workspace and board room. */
async function joinSecond(
  s: Scene,
  second: Awaited<ReturnType<typeof secondWorkspace>>,
  who: { userId: string; episodeId: string | null },
  role: 'MEMBER' | 'OWNER',
  socket?: Socket,
): Promise<void> {
  await insertWorkspaceMembership(fixtureClient(), {
    workspaceId: second.workspaceId,
    organizationId: s.organizationId,
    userId: who.userId,
    organizationMembershipId: who.episodeId ?? undefined,
    role,
  });
  if (socket === undefined) return;
  expect(await ask(socket, 'subscribe', { scope: 'workspace', id: second.workspaceId })).toEqual({
    ok: true,
  });
  expect(await ask(socket, 'subscribe', { scope: 'board', id: second.boardId })).toEqual({
    ok: true,
  });
}

const signalKeys = (watched: Watched): string[] =>
  watched.signals.map(({ scope, id }) => `${scope}:${id}`).sort();

describe('a membership change at organization scope', () => {
  const act: Record<string, (s: Scene) => Promise<unknown>> = {
    remove: (s) =>
      as(s.organizationOwner.token)
        .post(`/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}/remove`)
        .expect(200),
    deactivate: (s) =>
      as(s.organizationOwner.token)
        .post(
          `/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}/deactivate`,
        )
        .expect(200),
    leave: (s) => as(s.member.token).post(`/organizations/${s.organizationId}/leave`).expect(204),
  };

  it.each(Object.keys(act))(
    'takes the sockets out of every room of the organization on %s, and keeps the others',
    async (command) => {
      const s = await scene();
      const elsewhere = await ownedOrganization();
      await insertOrganizationMembership(fixtureClient(), {
        organizationId: elsewhere.organization.id,
        userId: s.member.userId,
        role: 'MEMBER',
      });
      const member = await watch(s.member, s);
      expect(
        await ask(member.socket, 'subscribe', {
          scope: 'organization',
          id: elsewhere.organization.id,
        }),
      ).toEqual({ ok: true });

      await act[command]?.(s);
      await flush(member);

      expect(revokedRooms(member)).toEqual(allRooms(s).sort());
      const stays = nameOf('organization', elsewhere.organization.id);
      expect(await deliveredTo(member.socket, member.userId, [...allRooms(s), stays])).toEqual([
        stays,
      ]);
    },
  );

  it('takes every socket out of every room of the organization, across two workspaces', async () => {
    const s = await scene();
    const second = await secondWorkspace(s);
    await joinSecond(s, second, s.member, 'MEMBER');
    const a = await watch(s.member, s);
    const b = await watch(s.member, s, ['board'], 'polling');
    for (const [scope, id] of [
      ['workspace', second.workspaceId],
      ['board', second.boardId],
    ] as const) {
      expect(await ask(a.socket, 'subscribe', { scope, id })).toEqual({ ok: true });
    }
    const bystander = await watch(s.organizationOwner, s, ['organization', 'workspace']);
    expect(
      await ask(bystander.socket, 'subscribe', { scope: 'workspace', id: second.workspaceId }),
    ).toEqual({ ok: true });

    await as(s.organizationOwner.token)
      .post(`/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}/remove`)
      .expect(200);
    await flush(a);
    await flush(b);
    await flush(bystander);

    expect(revokedRooms(a)).toEqual([...allRooms(s), ...second.rooms].sort());
    expect(revokedRooms(b)).toEqual([nameOf('board', s.boardId)]);
    expect(a.signals).toEqual([]);
    expect(b.signals).toEqual([]);
    // One organization signal and one signal per affected workspace, each once.
    expect(signalKeys(bystander)).toEqual(
      [
        nameOf('organization', s.organizationId),
        nameOf('workspace', s.workspaceId),
        nameOf('workspace', second.workspaceId),
      ].sort(),
    );
  });

  it('does not join the rooms again on reactivation: a new subscribe is needed', async () => {
    const s = await scene();
    const member = await watch(s.member, s);
    const path = `/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}`;
    await as(s.organizationOwner.token).post(`${path}/deactivate`).expect(200);
    await as(s.organizationOwner.token).post(`${path}/reactivate`).expect(200);
    await flush(member);

    expect(revokedRooms(member)).toEqual(allRooms(s).sort());
    expect(await deliveredTo(member.socket, member.userId, allRooms(s))).toEqual([]);
    expect(
      await ask(member.socket, 'subscribe', { scope: 'workspace', id: s.workspaceId }),
    ).toEqual({ ok: true });
    expect(
      await deliveredTo(member.socket, member.userId, [nameOf('workspace', s.workspaceId)]),
    ).toEqual([nameOf('workspace', s.workspaceId)]);
  });
});

describe('a membership change at workspace scope', () => {
  const act: Record<string, (s: Scene) => Promise<unknown>> = {
    remove: (s) =>
      as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
        .expect(200),
    deactivate: (s) =>
      as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/deactivate`)
        .expect(200),
    leave: (s) => as(s.member.token).post(`/workspaces/${s.workspaceId}/leave`).expect(204),
  };

  it.each(Object.keys(act))(
    'takes the sockets out of the workspace, board and card rooms on %s and keeps the organization room',
    async (command) => {
      const s = await scene();
      const member = await watch(s.member, s);

      await act[command]?.(s);
      await flush(member);

      const left = [
        nameOf('workspace', s.workspaceId),
        nameOf('board', s.boardId),
        nameOf('card', s.cardId),
      ].sort();
      expect(revokedRooms(member)).toEqual(left);
      expect(await deliveredTo(member.socket, member.userId, allRooms(s))).toEqual([
        nameOf('organization', s.organizationId),
      ]);
    },
  );

  it('keeps the workspace rooms of an Organization Owner removed from the workspace (FR-10)', async () => {
    const s = await scene();
    const second = await actorIn(s.organizationId, 'owner');
    const episodeId = await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: s.workspaceId,
      organizationId: s.organizationId,
      userId: second.userId,
      organizationMembershipId: second.episodeId ?? undefined,
      role: 'MEMBER',
    });
    const watched = await watch(second, s);

    await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${episodeId}/remove`)
      .expect(200);
    await flush(watched);

    expect(watched.revoked).toEqual([]);
    expect(await deliveredTo(watched.socket, watched.userId, allRooms(s))).toEqual(allRooms(s));
  });

  it('keeps the rooms of the other workspace of an owner who is removed from this one', async () => {
    const s = await scene();
    const second = await secondWorkspace(s);
    await joinSecond(s, second, s.member, 'OWNER');
    const member = await watch(s.member, s);
    for (const [scope, id] of [
      ['workspace', second.workspaceId],
      ['board', second.boardId],
    ] as const) {
      expect(await ask(member.socket, 'subscribe', { scope, id })).toEqual({ ok: true });
    }

    await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
      .expect(200);
    await flush(member);

    expect(revokedRooms(member)).toEqual(
      [
        nameOf('workspace', s.workspaceId),
        nameOf('board', s.boardId),
        nameOf('card', s.cardId),
      ].sort(),
    );
    expect(
      await deliveredTo(member.socket, member.userId, [...allRooms(s), ...second.rooms]),
    ).toEqual([nameOf('organization', s.organizationId), ...second.rooms]);
  });

  it('does not join the workspace rooms again on reactivation: a new subscribe is needed', async () => {
    const s = await scene();
    const member = await watch(s.member, s);
    const path = `/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}`;
    await as(s.owner.token).post(`${path}/deactivate`).expect(200);
    await as(s.owner.token).post(`${path}/reactivate`).expect(200);
    await flush(member);

    expect(revokedRooms(member)).toEqual(
      [
        nameOf('workspace', s.workspaceId),
        nameOf('board', s.boardId),
        nameOf('card', s.cardId),
      ].sort(),
    );
    expect(await deliveredTo(member.socket, member.userId, allRooms(s))).toEqual([
      nameOf('organization', s.organizationId),
    ]);
    expect(
      await ask(member.socket, 'subscribe', { scope: 'workspace', id: s.workspaceId }),
    ).toEqual({ ok: true });
  });

  it('sends the person nothing of the scope after their own removal, not even its signal', async () => {
    const s = await scene();
    const member = await watch(s.member, s, ['organization', 'workspace']);
    const bystander = await watch(s.owner, s, ['workspace']);

    await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
      .expect(200);
    await as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ name: uniqueWorkspaceName() })
      .expect(200);
    await flush(member);
    await flush(bystander);

    expect(member.signals).toEqual([]);
    // The room that stays hears of the removal and of the rename.
    expect(bystander.signals).toEqual([
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
    ]);
  });
});

describe('the signals of the governance paths', () => {
  it('tells the organization and each workspace of the person when an organization episode changes', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['organization', 'workspace']);

    await as(s.organizationOwner.token)
      .post(
        `/organizations/${s.organizationId}/members/${s.memberOrganizationEpisodeId}/deactivate`,
      )
      .expect(200);
    await flush(bystander);

    expect(bystander.signals).toHaveLength(2);
    expect(bystander.signals).toEqual(
      expect.arrayContaining([
        { scope: 'organization', id: s.organizationId, boardRevision: null },
        { scope: 'workspace', id: s.workspaceId, boardRevision: null },
      ]),
    );
  });

  it('signals an invitation only when it changed the list, and a no-op update never', async () => {
    const s = await scene();
    const bystander = await watch(s.organizationOwner, s, ['organization']);
    const email = fakeEmail();
    const invite = () =>
      as(s.organizationOwner.token)
        .post(`/organizations/${s.organizationId}/invitations`)
        .send({ email, role: 'MEMBER' });
    expect((await invite()).status).toBe(201);
    // The same pending invitation comes back as it is: nothing changed.
    expect((await invite()).status).toBe(200);
    await as(s.organizationOwner.token)
      .patch(`/organizations/${s.organizationId}`)
      .send({ name: recordSecret(`Renamed ${email}`) })
      .expect(200);
    await flush(bystander);

    expect(bystander.signals).toEqual([
      { scope: 'organization', id: s.organizationId, boardRevision: null },
      { scope: 'organization', id: s.organizationId, boardRevision: null },
    ]);
  });

  it('signals a workspace update only when a value changed', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['workspace']);
    const current = (await as(s.owner.token).get(`/workspaces/${s.workspaceId}`)).body as {
      data: { name: string };
    };
    await as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ name: current.data.name })
      .expect(200);
    await flush(bystander);
    expect(bystander.signals).toEqual([]);

    await as(s.owner.token)
      .patch(`/workspaces/${s.workspaceId}`)
      .send({ name: uniqueWorkspaceName() })
      .expect(200);
    await flush(bystander);
    expect(bystander.signals).toEqual([
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
    ]);
  });

  it('signals the status labels only when a label changed', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['workspace']);
    const rename = (name: string) =>
      as(s.owner.token)
        .patch(`/workspaces/${s.workspaceId}/status-labels`)
        .send({ labels: { TO_DO: name } })
        .expect(200);
    const name = recordSecret(`Label ${uniqueBoardName()}`).slice(0, 40);

    await rename(name);
    await flush(bystander);
    expect(bystander.signals).toEqual([
      { scope: 'workspace', id: s.workspaceId, boardRevision: null },
    ]);

    await rename(name); // the same label again: nothing changed
    await flush(bystander);
    expect(bystander.signals).toHaveLength(1);
  });

  it('sends no signal for a request that is refused', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['workspace']);
    expectError(
      await as(s.member.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
        .send(),
      'FORBIDDEN',
      403,
    );
    await flush(bystander);
    expect(bystander.signals).toEqual([]);
  });
});

describe('a subscribe against a revocation', () => {
  /** Holds the join of `room` on the server's socket until the returned function is called. */
  function holdJoin(socket: Socket, room: string) {
    const server = realtime().server.sockets.sockets.get(socket.id ?? '');
    if (server === undefined) throw new Error('The server holds no socket for the client.');
    const reached = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const join = server.join.bind(server);
    server.join = (target: string | string[]) => {
      if (target !== room) return join(target);
      reached.resolve(undefined);
      return gate.promise.then(() => join(target));
    };
    return {
      reached: reached.promise,
      release: () => {
        gate.resolve(undefined);
      },
    };
  }

  it('ends with the socket out of the room when the removal commits between the check and the join', async () => {
    const s = await scene();
    const member = await watch(s.member, s, []);
    const room = nameOf('workspace', s.workspaceId);
    const held = holdJoin(member.socket, room);

    const pending = ask(member.socket, 'subscribe', { scope: 'workspace', id: s.workspaceId });
    await held.reached; // the check passed: the person was still a member
    await as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
      .expect(200); // the revocation ran, and the socket was in no room yet
    held.release();

    expect(await pending).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await deliveredTo(member.socket, member.userId, [room])).toEqual([]);
  });

  it('leaves the room and answers INTERNAL_ERROR when the second check cannot be read', async () => {
    const s = await scene();
    const member = await watch(s.member, s, []);
    const room = nameOf('workspace', s.workspaceId);
    const held = holdJoin(member.socket, room);

    const pending = ask(member.socket, 'subscribe', { scope: 'workspace', id: s.workspaceId });
    await held.reached;
    await appGet(RealtimeRevocation).revoke(member.userId); // moves the counter, nothing changed
    jest.spyOn(appGet(PrismaService), '$queryRaw').mockRejectedValueOnce(new Error('unreadable'));
    held.release();

    expect(await pending).toEqual({ ok: false, code: 'INTERNAL_ERROR' });
    expect(await deliveredTo(member.socket, member.userId, [room])).toEqual([]);
  });
});

describe('a revocation that cannot read the database', () => {
  it('keeps the rooms, writes one line and does not throw; the next periodic pass repairs it', async () => {
    const s = await scene();
    const member = await watch(s.member, s, ['workspace']);
    const room = nameOf('workspace', s.workspaceId);
    // The membership ended with no command, so nothing but the revocation below looks at it.
    await fixtureClient().query(
      `UPDATE workspace_memberships
          SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now(), updated_at = now()
        WHERE id = $1`,
      [s.memberEpisodeId],
    );
    const mark = logMark();
    jest.spyOn(appGet(PrismaService), '$queryRaw').mockRejectedValueOnce(new Error('unreadable'));

    await expect(appGet(RealtimeRevocation).revoke(member.userId)).resolves.toBeUndefined();
    await flush(member);

    expect(member.revoked).toEqual([]);
    expect(logged('realtime.reauthorization_failed', mark)).toHaveLength(1);
    expect(logged('realtime.reauthorization_failed', mark)[0]).toMatchObject({
      source: 'revocation',
    });
    expect(await deliveredTo(member.socket, member.userId, [room])).toEqual([room]);

    await appGet(RealtimeReauthorization).sweep();
    await flush(member);
    expect(member.revoked).toEqual([{ scope: 'workspace', id: s.workspaceId }]);
    expect(await deliveredTo(member.socket, member.userId, [room])).toEqual([]);
  });
});

/** Polls PostgreSQL until `count` backends of this database wait for a lock on `boards`. */
async function waitForWaitersOnBoards(count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await fixtureClient().query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting
         FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation
        WHERE c.relname = 'boards' AND NOT l.granted
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    if (rows[0]?.waiting === count) return;
    if (Date.now() > deadline) throw new Error(`Never ${String(count)} waiters on boards.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('a revocation and a periodic pass that wait on the same check', () => {
  it('sends one subscription.revoked per room, whichever of them leaves it', async () => {
    const s = await scene();
    const member = await watch(s.member, s, ['board']);
    const locker = await openClient();
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE boards IN ACCESS EXCLUSIVE MODE');
    let removal: Promise<void>;
    let pass: Promise<void>;
    try {
      removal = as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
        .expect(200)
        .then(() => undefined);
      await waitForWaitersOnBoards(1); // the revocation reads the board
      pass = appGet(RealtimeReauthorization).sweep();
      await waitForWaitersOnBoards(2); // so does the pass, on the same socket
    } finally {
      await locker.query('COMMIT');
      await locker.end();
    }
    await removal;
    await pass;
    await flush(member);

    expect(member.revoked).toEqual([{ scope: 'board', id: s.boardId }]);
  });
});

describe('a signal send against a revocation (V-10.4)', () => {
  it('delivers a signal sent while the revocation waits as IDs only, and no signal after it', async () => {
    const s = await scene();
    const member = await watch(s.member, s, ['board']);
    const signal: InvalidateSignal = { scope: 'board', id: s.boardId, boardRevision: 7 };
    const locker = await openClient();
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE boards IN ACCESS EXCLUSIVE MODE');
    let removal: Promise<void>;
    try {
      removal = as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/remove`)
        .expect(200)
        .then(() => undefined);
      // The removal is committed and its revocation waits to read the board, shown by PostgreSQL.
      await waitForWaitersOnBoards(1);
      appGet(RealtimePublisher).publish([signal]);
      await flush(member);
      // flush() also parses each signal with the strict schema: scope, ID and revision only.
      expect(member.signals).toEqual([signal]);
      expect(member.revoked).toEqual([]);
    } finally {
      await locker.query('COMMIT');
      await locker.end();
    }
    await removal;
    await flush(member);
    expect(member.revoked).toEqual([{ scope: 'board', id: s.boardId }]);

    member.signals.length = 0;
    appGet(RealtimePublisher).publish([signal]);
    await flush(member);
    expect(member.signals).toEqual([]);
  });
});

describe('the other governance paths: the exact signal and the person they re-authorize', () => {
  const scoped = (scope: RealtimeScope, id: string): InvalidateSignal => ({
    scope,
    id,
    boardRevision: null,
  });

  it('tells the organization, and only it, that a workspace was created', async () => {
    const s = await scene();
    const bystander = await watch(s.organizationOwner, s, ['organization', 'workspace']);

    await createdWorkspace(s.organizationOwner.token, s.organizationId);
    await flush(bystander);

    expect(bystander.signals).toEqual([scoped('organization', s.organizationId)]);
  });

  it('tells the workspace, not the organization, that a workspace invitation was issued', async () => {
    const s = await scene();
    const bystander = await watch(s.owner, s, ['organization', 'workspace']);

    expectInvitation(
      await as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/invitations`)
        .send({ email: fakeEmail(), role: 'MEMBER' }),
      201,
    );
    await flush(bystander);

    expect(bystander.signals).toEqual([scoped('workspace', s.workspaceId)]);
  });

  it('tells the organization and the workspace of an accepted invitation, and re-authorizes the one who accepted', async () => {
    const s = await scene();
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await as(s.owner.token)
        .post(`/workspaces/${s.workspaceId}/invitations`)
        .send({ email: invitee.email, role: 'MEMBER' }),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    const bystander = await watch(s.owner, s, ['organization', 'workspace']);
    const revoke = jest.spyOn(appGet(RealtimeRevocation), 'revoke');

    await accept(invitee.token, token).expect(200);
    await flush(bystander);

    expect(bystander.signals).toHaveLength(2);
    expect(bystander.signals).toEqual(
      expect.arrayContaining([
        scoped('organization', s.organizationId),
        scoped('workspace', s.workspaceId),
      ]),
    );
    expect(revoke.mock.calls).toEqual([[invitee.userId]]);
  });

  it.each(['grant-reviewer', 'revoke-reviewer'])(
    'tells the workspace of %s and re-authorizes the member, not the Workspace Owner who did it',
    async (command) => {
      const s = await scene();
      const path = (name: string) =>
        `/workspaces/${s.workspaceId}/members/${s.memberEpisodeId}/${name}`;
      if (command === 'revoke-reviewer')
        await as(s.owner.token).post(path('grant-reviewer')).expect(200);
      const bystander = await watch(s.owner, s, ['organization', 'workspace']);
      const revoke = jest.spyOn(appGet(RealtimeRevocation), 'revoke');

      await as(s.owner.token).post(path(command)).expect(200);
      await flush(bystander);

      expect(bystander.signals).toEqual([scoped('workspace', s.workspaceId)]);
      expect(revoke.mock.calls).toEqual([[s.member.userId]]);
    },
  );
});
