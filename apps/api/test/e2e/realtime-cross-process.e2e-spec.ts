// V-10 (System Design §9.2) on two real API processes that share PostgreSQL and Redis, with
// Socket.IO clients of separate users: a signal crosses processes, a refused user receives
// nothing, a process that loses Redis misses signals and the revision probe repairs the state, a
// killed process is replaced by the other, and a revocation committed through one process
// reaches the sockets of the other. Each process reaches Redis through its own proxy, so a test
// injures one process's link and no other. "Nothing arrived" is shown by a later signal of the
// same sender on the same socket, never by a sleep: Redis delivers one publisher's messages in the
// order sent and Socket.IO delivers to one connection in the order sent. The application that
// Jest runs is a third process on the same Redis, for the specs that must hold a step of its own
// (a subscribe between its check and its join).
import { createClient } from '@redis/client';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server } from 'socket.io';
import type { InvalidateSignal, SubscriptionRevoked } from '@workaholyx/contracts';
import request from 'supertest';
import type { Socket } from 'socket.io-client';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { REDACTED } from '../../src/common/logging/redaction';
import { roomOf } from '../../src/modules/realtime/realtime.gateway';
import { SOCKET_TIMEOUT_MS } from '../../src/modules/realtime/redis-adapter';
import { RevocationCounter } from '../../src/modules/realtime/subscription-access';
import { insertBoard, insertWorkspaceMembership } from '../support/fixtures';
import {
  BUILD_AND_START_TIMEOUT_MS,
  type ApiProcess,
  buildApi,
  startApiProcess,
} from '../support/api-process';
import { appGet, cookie } from '../support/accounts-app';
import {
  fixtureClient,
  ownedWorkspace,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';
import { type RedisProxy, redisUrl, startRedisProxy } from '../support/redis-proxy';
import { ask, closeSockets, connectSocket, holdJoin, realtime } from '../support/sockets';

jest.setTimeout(120_000);

setupGovernanceApp({ env: () => ({ REDIS_URL: redisUrl() }) });
afterEach(closeSockets);

beforeAll(async () => {
  await buildApi();
}, BUILD_AND_START_TIMEOUT_MS);

interface Pair {
  readonly a: ApiProcess;
  readonly b: ApiProcess;
  /** The Redis link of `a` and of `b`. */
  readonly linkA: RedisProxy;
  readonly linkB: RedisProxy;
}

const started: { stop(): Promise<unknown> }[] = [];

afterEach(async () => {
  for (const entry of started.splice(0)) await entry.stop();
});

/** Two API processes, each behind a proxy of its own, started in parallel. */
async function startPair(): Promise<Pair> {
  const linkA = await startRedisProxy();
  const linkB = await startRedisProxy();
  started.push({ stop: () => linkA.close() }, { stop: () => linkB.close() });
  const start = async (link: RedisProxy): Promise<ApiProcess> => {
    const child = await startApiProcess(testDb().url, { REDIS_URL: link.url });
    started.push({ stop: () => child.stop() });
    return child;
  };
  const [a, b] = await Promise.all([start(linkA), start(linkB)]);
  await Promise.all([linkIs(a, 'up'), linkIs(b, 'up')]);
  return { a, b, linkA, linkB };
}

const waitUntil = async (done: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  const deadline = Date.now() + 15_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** The status of the process's Redis link in `/health/ready`. */
async function linkStatus(child: ApiProcess): Promise<string> {
  const response = await request(child.url).get('/health/ready');
  return (response.body as { checks: { realtime: { status: string } } }).checks.realtime.status;
}

const linkIs = (child: ApiProcess, status: 'up' | 'down'): Promise<void> =>
  waitUntil(async () => (await linkStatus(child)) === status, `the Redis link to be ${status}`);

/** The log lines of the process with this event. */
const logLines = (child: ApiProcess, event: string): Record<string, unknown>[] =>
  child
    .output()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === event);

/**
 * A revocation that reached a socket sooner than this cannot have come from the periodic check,
 * which first runs one interval after its process starts. A machine too slow to get here in time
 * fails the test loudly instead of letting the periodic check stand in for the message.
 */
function expectBeforeFirstSweep(processStartedAt: number): void {
  expect(Date.now() - processStartedAt).toBeLessThan(
    CONFIGURED_VALUES.realtimeReauthorizationIntervalSeconds * 1000,
  );
}

/**
 * A Redis account that may connect, subscribe and ping but not publish, so Redis itself refuses
 * every send of a process that uses it while its link stays up. Removed when the test ends.
 */
async function refusingPublishUrl(): Promise<{ url: string; name: string; password: string }> {
  const name = `fake-readonly-${uuidv7()}`;
  const password = `fake-password-${uuidv7()}`;
  const admin = createClient({ url: redisUrl() });
  await admin.connect();
  await admin.sendCommand([
    'ACL',
    'SETUSER',
    name,
    'on',
    `>${password}`,
    '~*',
    '&*',
    '-@all',
    '+@connection',
    '+subscribe',
    '+psubscribe',
    '+unsubscribe',
    '+punsubscribe',
  ]);
  started.push({
    stop: async () => {
      await admin.sendCommand(['ACL', 'DELUSER', name]);
      admin.destroy();
    },
  });
  const url = new URL(redisUrl());
  url.username = name;
  url.password = password;
  return { url: url.toString(), name, password };
}

const post = (child: ApiProcess, token: string, path: string, body: object = {}) =>
  request(child.url).post(path).set('Cookie', cookie(token)).send(body);
const get = (child: ApiProcess, token: string, path: string) =>
  request(child.url).get(path).set('Cookie', cookie(token));

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision ?? -1);
}

interface Who {
  readonly token: string;
  readonly userId: string;
}

interface Workspace {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly organizationOwner: Who;
  readonly owner: Who;
  readonly boardId: string;
  /** Creates a card on the board through `child`; the answer must be 200. */
  addCard(child: ApiProcess, boardId?: string): Promise<void>;
}

/** A workspace with an owner and one board; cards are created by the owner. */
async function workspace(): Promise<Workspace> {
  const base = await ownedWorkspace();
  await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
    base.workspaceId,
  ]);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId: base.workspaceId,
    createdByUserId: base.owner.userId,
    name: uniqueBoardName(),
  });
  return {
    ...base,
    boardId,
    async addCard(child, onBoard = boardId) {
      const response = await post(child, base.owner.token, `/boards/${onBoard}/cards`, {
        operationId: uuidv7(),
        title: `Card ${uuidv7()}`,
        assigneeUserId: base.owner.userId,
      });
      expect(response.status).toBe(200);
    },
  };
}

interface Listener {
  readonly socket: Socket;
  readonly signals: InvalidateSignal[];
  readonly revoked: SubscriptionRevoked[];
}

/** A client of `child` that records what it is sent, subscribed to the boards given. */
async function listen(
  child: ApiProcess,
  who: Who,
  boards: readonly string[] = [],
): Promise<Listener> {
  const socket = await connectSocket({ token: who.token, url: child.url });
  const listener: Listener = { socket, signals: [], revoked: [] };
  socket.on('invalidate', (signal: InvalidateSignal) => listener.signals.push(signal));
  socket.on('subscription.revoked', (event: SubscriptionRevoked) => listener.revoked.push(event));
  for (const id of boards) {
    expect(await ask(socket, 'subscribe', { scope: 'board', id })).toEqual({ ok: true });
  }
  return listener;
}

const signalsOf = (listener: Listener, boardId: string): InvalidateSignal[] =>
  listener.signals.filter(({ scope, id }) => scope === 'board' && id === boardId);

const received = (listener: Listener, boardId: string): Promise<void> =>
  waitUntil(() => signalsOf(listener, boardId).length > 0, `a signal for board ${boardId}`);

describe('delivery across processes (V-10)', () => {
  it('reaches a subscriber on the other process, and a refused user receives nothing', async () => {
    const { a, b } = await startPair();
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    // The refused user owns a workspace of their own: its board is the marker of their socket.
    const other = await workspace();
    const subscriber = await listen(b, reader, [w.boardId]);
    const refused = await listen(b, other.owner, [other.boardId]);
    expect(await ask(refused.socket, 'subscribe', { scope: 'board', id: w.boardId })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });

    await w.addCard(a);
    await other.addCard(a);

    await received(subscriber, w.boardId);
    expect(signalsOf(subscriber, w.boardId)).toEqual([
      { scope: 'board', id: w.boardId, boardRevision: await boardRevision(w.boardId) },
    ]);
    await received(refused, other.boardId);
    expect(signalsOf(refused, w.boardId)).toEqual([]);
  });
});

describe('a process that loses Redis (V-10)', () => {
  it('misses a signal, and the revision probe answers the newer revision once the link returns', async () => {
    const { a, b, linkB } = await startPair();
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const second = await insertBoard(fixtureClient(), {
      workspaceId: w.workspaceId,
      createdByUserId: w.owner.userId,
      name: uniqueBoardName(),
    });
    const subscriber = await listen(b, reader, [w.boardId, second]);
    const before = await boardRevision(w.boardId);

    linkB.cut();
    await linkIs(b, 'down');
    await w.addCard(a);
    // The marker is made through `b` itself, so it reaches its socket with the link cut; the
    // change of `a` was published earlier and never arrives.
    await w.addCard(b, second);
    await received(subscriber, second);

    expect(signalsOf(subscriber, w.boardId)).toEqual([]);
    linkB.restore();
    await linkIs(b, 'up');
    const probe = await get(b, reader.token, `/boards/${w.boardId}/revision`);
    expect(probe.status).toBe(200);
    expect((probe.body as { data: { boardRevision: number } }).data.boardRevision).toBe(
      await boardRevision(w.boardId),
    );
    expect(await boardRevision(w.boardId)).toBeGreaterThan(before);

    // The restored link carries signals again: its channels were joined again.
    await w.addCard(a);
    await received(subscriber, w.boardId);
  });

  it('does not send a signal late that its own link could not send, and still answers the command', async () => {
    const { a, b, linkA } = await startPair();
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const second = await insertBoard(fixtureClient(), {
      workspaceId: w.workspaceId,
      createdByUserId: w.owner.userId,
      name: uniqueBoardName(),
    });
    const subscriber = await listen(b, reader, [w.boardId, second]);

    linkA.cut();
    await linkIs(a, 'down');
    const revision = await boardRevision(w.boardId);
    await w.addCard(a); // answers 200 and commits although it could not tell the other process
    expect(await boardRevision(w.boardId)).toBeGreaterThan(revision);
    expect(logLines(a, 'realtime.publish_failed')).toEqual([
      expect.objectContaining({ scopes: ['board'] }),
    ]);

    linkA.restore();
    await linkIs(a, 'up');
    await w.addCard(a, second);
    await received(subscriber, second);

    expect(signalsOf(subscriber, w.boardId)).toEqual([]);
    expect(a.output()).not.toMatch(/unhandled/i);
  });

  it('starts while Redis is down, writes one down line, and joins the channels once Redis answers', async () => {
    const linkA = await startRedisProxy();
    const linkB = await startRedisProxy();
    started.push({ stop: () => linkA.close() }, { stop: () => linkB.close() });
    linkA.cut();
    const a = await startApiProcess(testDb().url, { REDIS_URL: linkA.url });
    started.push({ stop: () => a.stop() });
    const b = await startApiProcess(testDb().url, { REDIS_URL: linkB.url });
    started.push({ stop: () => b.stop() });
    await waitUntil(() => linkA.refused() >= 3, 'three reconnect attempts');

    const ready = await request(a.url).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      status: 'degraded',
      checks: { realtime: { status: 'down', reason: 'UNAVAILABLE' } },
    });
    expect(logLines(a, 'realtime.redis').map(({ state }) => state)).toEqual(['down']);

    linkA.restore();
    await linkIs(a, 'up');
    await linkIs(b, 'up');
    expect(logLines(a, 'realtime.redis').map(({ state }) => state)).toEqual(['down', 'up']);
    // The process that started without Redis now hears the other one.
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const subscriber = await listen(a, reader, [w.boardId]);
    await w.addCard(b);
    await received(subscriber, w.boardId);
    expect(a.output()).not.toMatch(/unhandled/i);
  });
});

describe('a process whose own Redis link fails (V-10)', () => {
  it('still signals and revokes its own sockets, and says so when it cannot tell the others', async () => {
    const startedAt = Date.now();
    const { a, linkA } = await startPair();
    const w = await workspace();
    const member = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const local = await listen(a, member, [w.boardId]);

    linkA.cut();
    await linkIs(a, 'down');
    await w.addCard(a);
    await received(local, w.boardId);
    const removal = await post(
      a,
      w.owner.token,
      `/workspaces/${w.workspaceId}/members/${String(member.workspaceEpisodeId)}/remove`,
    );
    expect(removal.status).toBe(200);
    await waitUntil(() => local.revoked.length > 0, 'the revocation of its own socket');

    expectBeforeFirstSweep(startedAt);
    expect(local.revoked).toEqual([{ scope: 'board', id: w.boardId }]);
    await waitUntil(
      () => logLines(a, 'realtime.reauthorization_failed').length > 0,
      'the line for the revocation it could not send',
    );
    expect(logLines(a, 'realtime.reauthorization_failed')).toEqual([
      expect.objectContaining({ source: 'revocation_send' }),
    ]);
    expect((await request(a.url).get('/health/live')).status).toBe(200);
  });

  it('logs the sends that Redis refuses while its link counts as up, and never prints the credentials', async () => {
    const startedAt = Date.now();
    const { url, name, password } = await refusingPublishUrl();
    const child = await startApiProcess(testDb().url, { REDIS_URL: url });
    started.push({ stop: () => child.stop() });
    await linkIs(child, 'up');
    const w = await workspace();
    const member = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const local = await listen(child, member, [w.boardId]);

    await w.addCard(child); // answers 200, commits and reaches the subscriber of its own process
    await received(local, w.boardId);
    await waitUntil(
      () => logLines(child, 'realtime.publish_failed').length > 0,
      'the line for the send Redis refused',
    );
    // The error type and nothing of what Redis said: its message names the command and the user.
    const redactedError = { type: 'Error', message: REDACTED, stack: REDACTED, cause: REDACTED };
    expect(logLines(child, 'realtime.publish_failed')).toEqual([
      expect.objectContaining({ scopes: ['board'], error: redactedError }),
    ]);
    expect(await linkStatus(child)).toBe('up');

    const removal = await post(
      child,
      w.owner.token,
      `/workspaces/${w.workspaceId}/members/${String(member.workspaceEpisodeId)}/remove`,
    );
    expect(removal.status).toBe(200);
    await waitUntil(() => local.revoked.length > 0, 'the revocation of its own socket');
    expectBeforeFirstSweep(startedAt);
    await waitUntil(
      () => logLines(child, 'realtime.reauthorization_failed').length > 0,
      'the line for the revocation Redis refused',
    );
    expect(logLines(child, 'realtime.reauthorization_failed')).toEqual([
      expect.objectContaining({ source: 'revocation_send', error: redactedError }),
    ]);
    for (const secret of [password, name, 'redis://', 'NOPERM']) {
      expect(child.output()).not.toContain(secret);
    }
  });
});

describe('a process whose Redis link freezes (V-10)', () => {
  it('logs the send the link never answers, reports the link down, and both directions work again once it thaws', async () => {
    const { a, b, linkA } = await startPair();
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const heardByB = await listen(b, reader, [w.boardId]);
    const heardByA = await listen(a, reader, [w.boardId]);

    linkA.freeze();
    await w.addCard(a); // answers 200 and commits; the send is written and never answered
    await waitUntil(
      () => logLines(a, 'realtime.publish_failed').length > 0,
      'the line for the send a frozen link never answered',
    );
    expect(logLines(a, 'realtime.publish_failed')).toEqual([
      expect.objectContaining({ scopes: ['board'] }),
    ]);
    await linkIs(a, 'down');
    expect(signalsOf(heardByB, w.boardId)).toEqual([]);

    linkA.thaw();
    await linkIs(a, 'up');
    heardByA.signals.length = 0;
    await w.addCard(a);
    await received(heardByB, w.boardId); // a sends again
    await w.addCard(b);
    await received(heardByA, w.boardId); // a hears again: its subscriptions were restored
    expect(a.output()).not.toMatch(/unhandled/i);
  });
});

describe('a healthy link with no traffic', () => {
  it('stays open past the socket timeout: the pings keep it from looking stalled', async () => {
    const link = await startRedisProxy();
    started.push({ stop: () => link.close() });
    const child = await startApiProcess(testDb().url, { REDIS_URL: link.url });
    started.push({ stop: () => child.stop() });
    await linkIs(child, 'up');
    const connections = link.accepted(); // one per client

    // Only time can show that a connection survives its own timeout; nothing is requested of the
    // process meanwhile, so nothing but its own pings crosses the link.
    await new Promise((resolve) => setTimeout(resolve, SOCKET_TIMEOUT_MS + 2_000));

    expect(link.accepted()).toBe(connections);
    expect(logLines(child, 'realtime.redis').map(({ state }) => state)).toEqual(['up']);
  });
});

describe('a stopped process (V-10)', () => {
  it('lets a client of a killed process connect to the other, subscribe and read the current revision', async () => {
    const { a, b } = await startPair();
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const first = await listen(a, reader, [w.boardId]);
    const gone = new Promise<void>((resolve) => {
      first.socket.once('disconnect', () => {
        resolve();
      });
    });

    await a.kill();
    await gone;
    await w.addCard(b);

    const again = await listen(b, reader, [w.boardId]);
    const probe = await get(b, reader.token, `/boards/${w.boardId}/revision`);
    expect((probe.body as { data: { boardRevision: number } }).data.boardRevision).toBe(
      await boardRevision(w.boardId),
    );
    await w.addCard(b);
    await received(again, w.boardId);
  });
});

describe('a revocation across processes (V-10)', () => {
  it('takes the socket of the other process out of the room, and sends it nothing after', async () => {
    const startedAt = Date.now();
    const { a, b } = await startPair();
    const w = await workspace();
    const member = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    // A second workspace the member keeps: its board is the marker of the member's socket.
    const keptId = await workspaceIn(w.organizationId, w.organizationOwner.userId);
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      keptId,
    ]);
    await insertWorkspaceMembership(fixtureClient(), {
      workspaceId: keptId,
      organizationId: w.organizationId,
      userId: member.userId,
      organizationMembershipId: member.episodeId ?? undefined,
      role: 'MEMBER',
      status: 'ACTIVE',
      deactivatedAt: null,
      endReason: null,
      endedAt: null,
    });
    const keptOwner = await workspaceActorIn(keptId, w.organizationId, 'workspace owner');
    const keptBoard = await insertBoard(fixtureClient(), {
      workspaceId: keptId,
      createdByUserId: keptOwner.userId,
      name: uniqueBoardName(),
    });
    const socket = await listen(b, member, [w.boardId, keptBoard]);

    const removal = await post(
      a,
      w.owner.token,
      `/workspaces/${w.workspaceId}/members/${String(member.workspaceEpisodeId)}/remove`,
    );
    expect(removal.status).toBe(200);
    await waitUntil(() => socket.revoked.length > 0, 'the revocation on the other process');
    expectBeforeFirstSweep(startedAt);
    expect(socket.revoked).toEqual([{ scope: 'board', id: w.boardId }]);

    socket.signals.length = 0;
    await w.addCard(a);
    const marker = await post(a, keptOwner.token, `/boards/${keptBoard}/cards`, {
      operationId: uuidv7(),
      title: `Card ${uuidv7()}`,
      assigneeUserId: keptOwner.userId,
    });
    expect(marker.status).toBe(200);
    await received(socket, keptBoard);

    expect(signalsOf(socket, w.boardId)).toEqual([]);
  });
});

describe('a subscribe against a revocation across processes (V-10)', () => {
  it('ends out of the room when the removal commits through another process between its check and its join', async () => {
    const a = await startApiProcess(testDb().url, { REDIS_URL: redisUrl() });
    started.push({ stop: () => a.stop() });
    await linkIs(a, 'up');
    const w = await workspace();
    const member = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    // The application Jest runs is the third process: its subscribe is the one held.
    const socket = await connectSocket({ token: member.token });
    const room = roomOf('board', w.boardId);
    const held = holdJoin(socket, room);

    const pending = ask(socket, 'subscribe', { scope: 'board', id: w.boardId });
    await held.reached; // the check passed: the person was still a member
    const counted = appGet(RevocationCounter).get(member.userId);
    const removal = await post(
      a,
      w.owner.token,
      `/workspaces/${w.workspaceId}/members/${String(member.workspaceEpisodeId)}/remove`,
    );
    expect(removal.status).toBe(200);
    await waitUntil(
      () => appGet(RevocationCounter).get(member.userId) > counted,
      'the revocation message on the process that holds the subscribe',
    );
    held.release();

    expect(await pending).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(
      realtime()
        .server.sockets.adapter.rooms.get(room)
        ?.has(socket.id ?? '') ?? false,
    ).toBe(false);
  });
});

describe('what another Redis client can read of a socket', () => {
  it('holds no session cookie, however the handshake carried it', async () => {
    const a = await startApiProcess(testDb().url, { REDIS_URL: redisUrl() });
    started.push({ stop: () => a.stop() });
    await linkIs(a, 'up');
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    const client = await listen(a, reader);

    // Any process on this Redis can ask every other one for its sockets, handshake included.
    const pub = createClient({ url: redisUrl() });
    const sub = pub.duplicate();
    await Promise.all([pub.connect(), sub.connect()]);
    const outsider = new Server({ adapter: createAdapter(pub, sub) });
    try {
      // The first request can leave before this adapter's own subscription is in place, and its
      // answers are then lost: ask again until the socket is in an answer.
      let mine: Awaited<ReturnType<typeof outsider.fetchSockets>>[number] | undefined;
      await waitUntil(async () => {
        mine = (await outsider.fetchSockets()).find(({ id }) => id === client.socket.id);
        return mine !== undefined;
      }, 'the socket in a remote fetch');
      expect(mine).toBeDefined();
      expect(mine?.handshake.headers.cookie).toBeUndefined();
      expect(JSON.stringify(mine?.handshake)).not.toContain(reader.token);
    } finally {
      // The server has no HTTP server to close; its adapter ends with its clients.
      pub.destroy();
      sub.destroy();
    }
  });
});

describe('the process itself', () => {
  it('exits 0 on SIGTERM while a client is connected', async () => {
    const link = await startRedisProxy();
    started.push({ stop: () => link.close() });
    const a = await startApiProcess(testDb().url, { REDIS_URL: link.url });
    await linkIs(a, 'up');
    const w = await workspace();
    const reader = await workspaceActorIn(w.workspaceId, w.organizationId, 'workspace member');
    await listen(a, reader, [w.boardId]);

    expect(await a.stop()).toBe(0);
    expect(a.output()).not.toMatch(/unhandled/i);
  });

  it('exits 1 and names the variable for a malformed REDIS_URL, without printing its value', async () => {
    const value = 'http://fake-redis-user:fake-redis-password@127.0.0.1:1';

    const failure = startApiProcess(testDb().url, { REDIS_URL: value });

    await expect(failure).rejects.toThrow(/exited with 1/);
    await expect(failure).rejects.toThrow(/startup\.failed/);
    await expect(failure).rejects.toThrow(/REDIS_URL/);
    await expect(failure).rejects.not.toThrow(/fake-redis/);
  });
});
