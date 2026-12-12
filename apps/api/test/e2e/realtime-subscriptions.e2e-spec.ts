// The socket on real PostgreSQL and a real Socket.IO client (System Design §4.1, §7.1, §8.2): the handshake and its refusals, who may subscribe to each of the four scopes,
// the parity of every answer with the scope's read route, the limits and the shutdown. Nothing is
// sent to a client in B9.1; delivery is shown with probes sent by the test through the server.
// Card titles and tokens are recorded secrets: none may reach a log line.
import type { IncomingMessage } from 'node:http';
import type { ErrorCode, RealtimeScope, SubscriptionAck } from '@workaholyx/contracts';
import { PrismaService } from '../../src/common/database/prisma.service';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  MAX_SUBSCRIPTIONS_PER_SOCKET,
  RealtimeGateway,
} from '../../src/modules/realtime/realtime.gateway';
import {
  clientAddress,
  MAX_SOCKETS_PER_ACCOUNT,
  ownRoom,
} from '../../src/modules/realtime/socket-handshake';
import { insertBoard, insertCard, insertWorkspaceMembership } from '../support/fixtures';
import {
  OTHER_ORIGIN,
  PUBLIC_ORIGIN,
  WORKSPACE_ACTOR_STATES,
  account,
  api,
  actorIn,
  appGet,
  closeApp,
  as,
  expectNoSecretLogged,
  extraSession,
  fixtureClient,
  linesSince,
  logMark,
  lockWaiterPid,
  logged,
  openClient,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  uniqueBoardName,
  unknownToken,
  verifiedAccount,
  verifierOf,
  workspaceActorIn,
  workspaceIn,
  type WorkspaceActorState,
} from '../support/governance-app';
import {
  ask,
  closeSockets,
  closed,
  connectSocket,
  deliveredTo,
  openSocket,
  realtime,
  refusedWith,
} from '../support/sockets';

jest.setTimeout(60_000);

setupGovernanceApp();
afterEach(closeSockets);

interface Scene {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly cardId: string;
  readonly organizationOwner: { readonly userId: string; readonly token: string };
  readonly owner: { readonly userId: string; readonly token: string };
}

/** An active workspace with an owner, an Organization Owner, one board and one card. */
async function scene(): Promise<Scene> {
  const { organizationId, workspaceId, organizationOwner, owner } = await ownedWorkspace();
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  const { cardId } = await insertCard(fixtureClient(), {
    boardId,
    workspaceId,
    createdByUserId: owner.userId,
    assigneeUserId: owner.userId,
    title: recordSecret(`Card ${uuidv7()}`),
  });
  return { organizationId, workspaceId, boardId, cardId, organizationOwner, owner };
}

let shared: Promise<Scene> | undefined;
/** One scene for the tests that only read it. */
const sharedScene = (): Promise<Scene> => (shared ??= scene());

const idOf = (s: Scene, scope: RealtimeScope): string =>
  ({ organization: s.organizationId, workspace: s.workspaceId, board: s.boardId, card: s.cardId })[
    scope
  ];
const ROUTE: Record<RealtimeScope, string> = {
  organization: '/organizations',
  workspace: '/workspaces',
  board: '/boards',
  card: '/cards',
};
const SCOPES = Object.keys(ROUTE) as RealtimeScope[];

/** What the scope's read route answers the caller, as an ack. */
async function readAnswer(
  token: string,
  scope: RealtimeScope,
  id: string,
): Promise<SubscriptionAck> {
  const response = await as(token).get(`${ROUTE[scope]}/${id}`);
  if (response.status === 200) return { ok: true };
  return { ok: false, code: (response.body as { code: ErrorCode }).code };
}

/** Polls until `condition` holds; the wait is for a state, and the assertion is on that state. */
async function until(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('The condition did not hold in time.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const openSocketsOf = async (userId: string): Promise<number> =>
  (await realtime().server.in(ownRoom(userId)).fetchSockets()).length;

describe('the handshake', () => {
  it.each(['websocket', 'polling'] as const)(
    'admits a verified user over %s into the own room',
    async (transport) => {
      const user = await verifiedAccount();
      const socket = await connectSocket({ token: user.token, transport });
      expect(await deliveredTo(socket, user.userId, [ownRoom(user.userId)])).toEqual([
        ownRoom(user.userId),
      ]);
      expect(socket.io.engine.transport.name).toBe(transport);
    },
  );

  it('refuses a handshake without a valid session with UNAUTHENTICATED', async () => {
    const user = await verifiedAccount();
    const expired = await extraSession(user.userId);
    await fixtureClient().query(
      `UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE token_verifier = $1`,
      [verifierOf(expired)],
    );
    const revoked = await extraSession(user.userId);
    await fixtureClient().query(
      `UPDATE sessions SET revoked_at = now() WHERE token_verifier = $1`,
      [verifierOf(revoked)],
    );
    for (const token of [undefined, unknownToken(), 'not-a-token', expired, revoked]) {
      expect(await refusedWith({ token })).toBe('UNAUTHENTICATED');
      expect(await refusedWith({ token, transport: 'polling' })).toBe('UNAUTHENTICATED');
    }
  });

  it('refuses an unverified email with EMAIL_NOT_VERIFIED', async () => {
    const user = await account();
    expect(await refusedWith({ token: user.token })).toBe('EMAIL_NOT_VERIFIED');
  });

  it('touches the session once, as the HTTP guard does', async () => {
    const user = await verifiedAccount();
    const token = await extraSession(user.userId);
    const lastSeen = async (): Promise<number> => {
      const rows = await fixtureClient().query<{ age: number }>(
        `SELECT extract(epoch FROM now() - last_seen_at)::float AS age FROM sessions
          WHERE token_verifier = $1`,
        [verifierOf(token)],
      );
      return rows.rows[0]?.age ?? Number.NaN;
    };
    await fixtureClient().query(
      `UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE token_verifier = $1`,
      [verifierOf(token)],
    );
    expect(await lastSeen()).toBeGreaterThan(7_000);
    await connectSocket({ token });
    expect(await lastSeen()).toBeLessThan(60);
  });

  // The rule is OriginGuard's; this table is the proof that the two codings agree, case by case.
  it.each([
    [null, undefined],
    [PUBLIC_ORIGIN, undefined],
    [PUBLIC_ORIGIN, 'same-origin'],
    [null, 'none'],
    [OTHER_ORIGIN, undefined],
    [PUBLIC_ORIGIN, 'cross-site'],
    [PUBLIC_ORIGIN, 'same-site'],
    [null, 'bogus'],
    [OTHER_ORIGIN, 'same-origin'],
  ] as const)(
    'applies the origin rule of the HTTP guard to Origin %s and Sec-Fetch-Site %s',
    async (origin, site) => {
      const user = await verifiedAccount();
      let post = api().post('/auth/logout');
      if (origin !== null) post = post.set('Origin', origin);
      if (site !== undefined) post = post.set('Sec-Fetch-Site', site);
      const refusedOverHttp = (await post).status === 403;
      const outcome = await connectSocket({
        token: user.token,
        origin,
        headers: site === undefined ? {} : { 'Sec-Fetch-Site': site },
      }).then(
        () => 'connected',
        (error: unknown) => (error as Error).message,
      );
      expect(outcome).toBe(refusedOverHttp ? 'FORBIDDEN' : 'connected');
      // A foreign origin is refused whatever the transport.
      if (refusedOverHttp) {
        expect(
          await refusedWith({
            token: user.token,
            origin,
            transport: 'polling',
            headers: site === undefined ? {} : { 'Sec-Fetch-Site': site },
          }),
        ).toBe('FORBIDDEN');
      }
    },
  );

  it('counts connection attempts per address before the session lookup, ignoring a spoofed X-Forwarded-For', async () => {
    const user = await verifiedAccount();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      expect(
        await refusedWith({ headers: { 'X-Forwarded-For': `203.0.113.${String(attempt)}` } }),
      ).toBe('UNAUTHENTICATED');
    }
    expect(await refusedWith({ token: user.token })).toBe('RATE_LIMITED');
  });

  it('answers a foreign origin FORBIDDEN even when the address has used up its attempts', async () => {
    const user = await verifiedAccount();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      expect(await refusedWith({})).toBe('UNAUTHENTICATED');
    }
    expect(await refusedWith({ token: user.token, origin: OTHER_ORIGIN })).toBe('FORBIDDEN');
    expect(await refusedWith({ token: user.token })).toBe('RATE_LIMITED');
  });

  it('does not count an attempt that the origin rule refused', async () => {
    const user = await verifiedAccount();
    for (let attempt = 0; attempt < 61; attempt += 1) {
      expect(await refusedWith({ token: user.token, origin: OTHER_ORIGIN })).toBe('FORBIDDEN');
    }
    await connectSocket({ token: user.token });
  });

  it('serves no client, sends no CORS header and has only the default namespace', async () => {
    const user = await verifiedAccount();
    const handshake = await api()
      .get('/socket.io/?EIO=4&transport=polling')
      .set('Origin', OTHER_ORIGIN);
    // The probe opened an engine session; close it so it does not outlive this test.
    const sid = (JSON.parse(handshake.text.slice(1)) as { sid: string }).sid;
    // `clients` is protected in the typings; the engine keeps its sessions there.
    const engine = realtime().server.engine as unknown as {
      clients: Record<string, { close(discard: boolean): void } | undefined>;
    };
    engine.clients[sid]?.close(true);
    expect(handshake.headers['access-control-allow-origin']).toBeUndefined();
    expect(handshake.headers['access-control-allow-credentials']).toBeUndefined();
    const preflight = await api()
      .options('/socket.io/?EIO=4&transport=polling')
      .set('Origin', OTHER_ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    const script = await api().get('/socket.io/socket.io.js');
    expect(script.status).not.toBe(200);
    expect(script.headers['content-type'] ?? '').not.toContain('javascript');
    const refused = await new Promise<Error>((resolve) => {
      openSocket({ token: user.token, namespace: '/admin' }).once('connect_error', resolve);
    });
    expect(refused.message).toBe('Invalid namespace');
  });

  it('keys the limit on the first address from the right that is not a trusted proxy', () => {
    const request = (peer: string, forwarded?: string): IncomingMessage =>
      ({
        socket: { remoteAddress: peer },
        headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
      }) as unknown as IncomingMessage;
    const proxies = new Set(['10.0.0.1', '10.0.0.2']);
    expect(clientAddress(request('198.51.100.7', '203.0.113.1'), proxies)).toBe('198.51.100.7');
    expect(clientAddress(request('10.0.0.1', '203.0.113.1'), proxies)).toBe('203.0.113.1');
    expect(clientAddress(request('10.0.0.1', '1.2.3.4, 203.0.113.1, 10.0.0.2'), proxies)).toBe(
      '203.0.113.1',
    );
    expect(clientAddress(request('10.0.0.1', '10.0.0.2'), proxies)).toBe('10.0.0.2');
    expect(clientAddress(request('::ffff:10.0.0.1', '203.0.113.1'), proxies)).toBe('203.0.113.1');
    expect(clientAddress(request('10.0.0.1'), proxies)).toBe('10.0.0.1');
  });

  it('logs a refusal by its code and nothing of the request', async () => {
    const user = await verifiedAccount();
    const mark = logMark();
    await refusedWith({ token: user.token, origin: OTHER_ORIGIN });
    await refusedWith({});
    const lines = logged('realtime.handshake_refused', mark);
    expect(lines.map((line) => line.code)).toEqual(['FORBIDDEN', 'UNAUTHENTICATED']);
    for (const line of lines) {
      expect(Object.keys(line).sort()).toEqual(
        ['code', 'event', 'level', 'msg', 'pid', 'service', 'time'].sort(),
      );
    }
  });
});

describe('subscribing and the authorization matrix', () => {
  // The expected answer for each caller state the fixtures can make, written from the requirement
  // (a subscription is allowed exactly when the scope's read route answers 200) and not from the
  // code. A caller whose organization episode is DEACTIVATED and who has no workspace episode
  // fits no named column; the read routes answer NOT_FOUND for the workspace scopes and
  // FORBIDDEN for the organization, and so does the code.
  const MATRIX: Record<WorkspaceActorState, { workspaces: string; organization: string }> = {
    none: { workspaces: 'NOT_FOUND', organization: 'NOT_FOUND' },
    'organization member': { workspaces: 'NOT_FOUND', organization: 'ok' },
    'deactivated organization member': { workspaces: 'NOT_FOUND', organization: 'FORBIDDEN' },
    'ended in workspace': { workspaces: 'NOT_FOUND', organization: 'ok' },
    'deactivated in workspace': { workspaces: 'FORBIDDEN', organization: 'ok' },
    'deactivated in organization': { workspaces: 'FORBIDDEN', organization: 'FORBIDDEN' },
    'workspace member': { workspaces: 'ok', organization: 'ok' },
    'workspace owner': { workspaces: 'ok', organization: 'ok' },
    'organization owner': { workspaces: 'ok', organization: 'ok' },
    'other workspace owner': { workspaces: 'NOT_FOUND', organization: 'ok' },
  };
  const expectedAck = (answer: string): SubscriptionAck =>
    answer === 'ok' ? { ok: true } : { ok: false, code: answer as 'NOT_FOUND' | 'FORBIDDEN' };

  describe.each(SCOPES)('the %s scope', (scope) => {
    it.each(WORKSPACE_ACTOR_STATES)(
      'for a caller who is %s: the ack follows the matrix and the read route',
      async (state) => {
        const s = await sharedScene();
        const actor = await workspaceActorIn(s.workspaceId, s.organizationId, state);
        const socket = await connectSocket({ token: actor.token });
        const ack = await ask(socket, 'subscribe', { scope, id: idOf(s, scope) });
        const row = MATRIX[state];
        expect(ack).toEqual(
          expectedAck(scope === 'organization' ? row.organization : row.workspaces),
        );
        expect(ack).toEqual(await readAnswer(actor.token, scope, idOf(s, scope)));
        const room = `${scope}:${idOf(s, scope)}`;
        expect(await deliveredTo(socket, actor.userId, [room])).toEqual(ack.ok ? [room] : []);
      },
    );

    it('acks NOT_FOUND for an ID that does not exist, as the route does', async () => {
      const s = await sharedScene();
      const id = uuidv7();
      const socket = await connectSocket({ token: s.owner.token });
      expect(await ask(socket, 'subscribe', { scope, id })).toEqual({
        ok: false,
        code: 'NOT_FOUND',
      });
      expect(await readAnswer(s.owner.token, scope, id)).toEqual({ ok: false, code: 'NOT_FOUND' });
    });
  });

  it.each(SCOPES)(
    'lets an active Organization Owner subscribe to the %s scope although their workspace episode is DEACTIVATED, as the route does',
    async (scope) => {
      const s = await scene();
      const actor = await actorIn(s.organizationId, 'owner');
      await insertWorkspaceMembership(fixtureClient(), {
        workspaceId: s.workspaceId,
        organizationId: s.organizationId,
        userId: actor.userId,
        organizationMembershipId: actor.episodeId ?? undefined,
        role: 'MEMBER',
        status: 'DEACTIVATED',
        deactivatedAt: new Date('2026-11-01T00:00:00.000Z'),
      });
      const socket = await connectSocket({ token: actor.token });
      const ack = await ask(socket, 'subscribe', { scope, id: idOf(s, scope) });
      expect(ack).toEqual({ ok: true });
      expect(ack).toEqual(await readAnswer(actor.token, scope, idOf(s, scope)));
    },
  );

  it('lets an Organization Owner subscribe to a workspace that is pending activation, as the route does', async () => {
    const s = await sharedScene();
    const pending = await workspaceIn(
      s.organizationId,
      s.organizationOwner.userId,
      'PENDING_ACTIVATION',
    );
    const socket = await connectSocket({ token: s.organizationOwner.token });
    const ack = await ask(socket, 'subscribe', { scope: 'workspace', id: pending });
    expect(ack).toEqual(await readAnswer(s.organizationOwner.token, 'workspace', pending));
  });

  it('keeps an archived board subscribable, because reads stay allowed', async () => {
    const s = await sharedScene();
    const archived = await insertBoard(fixtureClient(), {
      workspaceId: s.workspaceId,
      createdByUserId: s.owner.userId,
      name: uniqueBoardName(),
      status: 'ARCHIVED',
      archivedAt: new Date(),
      archivedByUserId: s.owner.userId,
    });
    const socket = await connectSocket({ token: s.owner.token });
    expect(await ask(socket, 'subscribe', { scope: 'board', id: archived })).toEqual({ ok: true });
    expect(await readAnswer(s.owner.token, 'board', archived)).toEqual({ ok: true });
  });

  it('acks VALIDATION_ERROR for a malformed message', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const id = s.boardId;
    for (const payload of [
      { scope: 'board', id: 'not-a-uuid' },
      { scope: 'column', id },
      { scope: 'board', id, extra: true },
      { scope: 'board' },
      { id },
      null,
      undefined,
      'board',
    ]) {
      for (const event of ['subscribe', 'unsubscribe']) {
        expect(await ask(socket, event, payload)).toEqual({ ok: false, code: 'VALIDATION_ERROR' });
      }
    }
  });

  it('reads a message under the size limit and closes the socket on one over it', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const under = await ask(socket, 'subscribe', {
      scope: 'board',
      id: s.boardId,
      pad: 'x'.repeat(3_000),
    });
    expect(under).toEqual({ ok: false, code: 'VALIDATION_ERROR' });
    const gone = closed(socket);
    socket.emit('subscribe', { scope: 'board', id: s.boardId, pad: 'x'.repeat(5_000) });
    expect(await gone).toBe('transport close');
  });

  it('acks a repeated subscribe, and unsubscribe leaves the room and always acks', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const room = `board:${s.boardId}`;
    const message = { scope: 'board', id: s.boardId };
    expect(await ask(socket, 'subscribe', message)).toEqual({ ok: true });
    expect(await ask(socket, 'subscribe', message)).toEqual({ ok: true });
    expect(await deliveredTo(socket, s.owner.userId, [room])).toEqual([room]);
    expect(await ask(socket, 'unsubscribe', message)).toEqual({ ok: true });
    expect(await deliveredTo(socket, s.owner.userId, [room])).toEqual([]);
    expect(await ask(socket, 'unsubscribe', message)).toEqual({ ok: true });
  });

  it('leaves the rooms it holds when a repeated subscribe is refused, though no revocation ran', async () => {
    const s = await scene();
    const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    const socket = await connectSocket({ token: member.token });
    const rooms = [`board:${s.boardId}`, `organization:${s.organizationId}`];
    const board = { scope: 'board', id: s.boardId };
    const organization = { scope: 'organization', id: s.organizationId };
    expect(await ask(socket, 'subscribe', board)).toEqual({ ok: true });
    expect(await ask(socket, 'subscribe', organization)).toEqual({ ok: true });
    // Changed in the database only, as when the revocation was lost: this socket was never told.
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'REMOVED',
              ended_at = now(), updated_at = now() WHERE id = $1`,
      [member.workspaceEpisodeId],
    );
    await fixtureClient().query(
      `UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = now()
        WHERE id = $1`,
      [member.episodeId],
    );
    expect(await deliveredTo(socket, member.userId, rooms)).toEqual(rooms);

    expect(await ask(socket, 'subscribe', board)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await ask(socket, 'subscribe', organization)).toEqual({ ok: false, code: 'FORBIDDEN' });

    expect(await deliveredTo(socket, member.userId, rooms)).toEqual([]);
  });

  it('lets the caller name only the four scopes, never the own room', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const other = await connectSocket({ token: s.organizationOwner.token });
    for (const event of ['subscribe', 'unsubscribe']) {
      expect(await ask(socket, event, { scope: 'user', id: s.organizationOwner.userId })).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
      });
    }
    expect(await ask(socket, 'unsubscribe', { scope: 'user', id: s.owner.userId })).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
    });
    const own = ownRoom(s.owner.userId);
    const theirs = ownRoom(s.organizationOwner.userId);
    expect(await deliveredTo(socket, s.owner.userId, [own, theirs])).toEqual([own]);
    expect(await deliveredTo(other, s.organizationOwner.userId, [own, theirs])).toEqual([theirs]);
  });

  it('ignores a message that carries no acknowledgement', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const serverSocket = realtime().server.sockets.sockets.get(socket.id ?? '');
    if (serverSocket === undefined) throw new Error('The server holds no socket for the client.');
    // onAny runs when the message arrives, just before its handler, which does all its
    // synchronous work, the first database query included, before the next microtask.
    const arrived = new Promise<void>((resolve) => {
      serverSocket.onAny(() => {
        resolve();
      });
    });
    const query = jest.spyOn(appGet(PrismaService), '$queryRaw');
    socket.emit('subscribe', { scope: 'board', id: s.boardId });
    await arrived;
    expect(query).not.toHaveBeenCalled();
    expect(await deliveredTo(socket, s.owner.userId, [`board:${s.boardId}`])).toEqual([]);
  });

  it('answers INTERNAL_ERROR and logs the scope when the database fails', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const mark = logMark();
    jest
      .spyOn(appGet(PrismaService), '$queryRaw')
      .mockRejectedValueOnce(new Error('connection refused'));
    expect(await ask(socket, 'subscribe', { scope: 'board', id: s.boardId })).toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
    });
    const [line] = logged('realtime.subscribe_failed', mark);
    expect(line).toMatchObject({ event: 'realtime.subscribe_failed', scope: 'board' });
    expect(JSON.stringify(line)).not.toContain(s.boardId);
  });
});

describe('logging', () => {
  it('writes no line for a subscribe, an unsubscribe or a message that is refused', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const mark = logMark();
    await ask(socket, 'subscribe', { scope: 'board', id: s.boardId });
    await ask(socket, 'subscribe', { scope: 'board', id: uuidv7() });
    await ask(socket, 'subscribe', { scope: 'nowhere', id: s.boardId });
    await ask(socket, 'unsubscribe', { scope: 'board', id: s.boardId });
    expect(linesSince(mark)).toEqual([]);
  });
});

describe('the limits', () => {
  it('admits ten sockets of one account in this process and refuses the eleventh', async () => {
    const user = await verifiedAccount();
    const second = await extraSession(user.userId);
    const sockets = [];
    for (let n = 0; n < MAX_SOCKETS_PER_ACCOUNT; n += 1) {
      sockets.push(await connectSocket({ token: n % 2 === 0 ? user.token : second }));
    }
    expect(await refusedWith({ token: user.token })).toBe('RATE_LIMITED');
    expect(await openSocketsOf(user.userId)).toBe(MAX_SOCKETS_PER_ACCOUNT);
    // A refused attempt takes no slot, and a closed socket gives its slot back.
    sockets[0]?.disconnect();
    await until(async () => (await openSocketsOf(user.userId)) === MAX_SOCKETS_PER_ACCOUNT - 1);
    await connectSocket({ token: user.token });
    expect(await refusedWith({ token: user.token })).toBe('RATE_LIMITED');
  });

  /**
   * Starts a handshake for `token`, holds it on a PostgreSQL lock taken by `lock`, closes the
   * client while PostgreSQL shows it waiting, releases the lock, and returns once the handshake
   * middleware has called `next` for it, whatever it awaited.
   */
  async function closeWhileHandshakeWaits(
    token: string,
    lock: (locker: Awaited<ReturnType<typeof openClient>>) => Promise<void>,
  ): Promise<void> {
    // `_fns` holds the middleware of the namespace; it is private in the typings, and the only
    // place a test can see the handshake end without depending on which query it awaited.
    const namespace = realtime().server.of('/') as unknown as {
      _fns: ((socket: unknown, next: (error?: Error) => void) => void)[];
    };
    const handshake = namespace._fns[0];
    if (handshake === undefined) throw new Error('The namespace has no middleware.');
    let ended!: () => void;
    const done = new Promise<void>((resolve) => {
      ended = resolve;
    });
    namespace._fns[0] = (socket, next) => {
      handshake(socket, (error) => {
        next(error);
        ended();
      });
    };
    const enginesBefore = realtime().server.engine.clientsCount;
    const locker = await openClient();
    try {
      await locker.query('BEGIN');
      await lock(locker);
      const pending = openSocket({ token });
      // PostgreSQL shows the handshake waiting on the lock.
      await lockWaiterPid();
      pending.disconnect();
      await until(() => Promise.resolve(realtime().server.engine.clientsCount === enginesBefore));
      await locker.query('ROLLBACK');
      await done;
    } finally {
      namespace._fns[0] = handshake;
      await locker.end();
    }
    expect(realtime().server.of('/').sockets.size).toBe(0);
  }

  it.each([
    [
      'the session lookup waits on the table',
      async (locker: Awaited<ReturnType<typeof openClient>>): Promise<void> => {
        await locker.query('LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE');
      },
      false,
    ],
    [
      'the session touch waits on the row',
      async (locker: Awaited<ReturnType<typeof openClient>>): Promise<void> => {
        await locker.query('SELECT 1 FROM sessions FOR UPDATE');
      },
      true,
    ],
  ] as const)(
    'gives no slot to a connection that closes while %s',
    async (_name, lock, staleSession) => {
      const user = await verifiedAccount();
      // A session seen within the last hour is not touched; make it stale so the touch writes.
      if (staleSession) {
        await fixtureClient().query(
          `UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE token_verifier = $1`,
          [verifierOf(user.token)],
        );
      }
      await closeWhileHandshakeWaits(user.token, lock);
      for (let n = 0; n < MAX_SOCKETS_PER_ACCOUNT; n += 1) {
        await connectSocket({ token: user.token });
      }
      expect(await openSocketsOf(user.userId)).toBe(MAX_SOCKETS_PER_ACCOUNT);
      // The cancelled handshake neither took a slot nor gave one back.
      expect(await refusedWith({ token: user.token })).toBe('RATE_LIMITED');
    },
  );

  it('refuses the twenty-first subscription, not a repeat of one held, and counts again after an unsubscribe', async () => {
    const s = await scene();
    const boards = [s.boardId];
    while (boards.length < MAX_SUBSCRIPTIONS_PER_SOCKET + 1) {
      boards.push(
        await insertBoard(fixtureClient(), {
          workspaceId: s.workspaceId,
          createdByUserId: s.owner.userId,
          name: uniqueBoardName(),
        }),
      );
    }
    const socket = await connectSocket({ token: s.owner.token });
    for (const id of boards.slice(0, MAX_SUBSCRIPTIONS_PER_SOCKET)) {
      expect(await ask(socket, 'subscribe', { scope: 'board', id })).toEqual({ ok: true });
    }
    const last = boards[MAX_SUBSCRIPTIONS_PER_SOCKET] ?? '';
    expect(await ask(socket, 'subscribe', { scope: 'board', id: last })).toEqual({
      ok: false,
      code: 'RATE_LIMITED',
    });
    expect(await ask(socket, 'subscribe', { scope: 'board', id: s.boardId })).toEqual({ ok: true });
    expect(await ask(socket, 'unsubscribe', { scope: 'board', id: s.boardId })).toEqual({
      ok: true,
    });
    expect(await ask(socket, 'subscribe', { scope: 'board', id: last })).toEqual({ ok: true });
    // The own room and the socket's own ID room are not subscriptions.
    expect(await deliveredTo(socket, s.owner.userId, [ownRoom(s.owner.userId)])).toEqual([
      ownRoom(s.owner.userId),
    ]);
  });

  it('does not let messages sent together pass the subscription limit', async () => {
    const s = await scene();
    const boards: string[] = [];
    while (boards.length < MAX_SUBSCRIPTIONS_PER_SOCKET + 3) {
      boards.push(
        await insertBoard(fixtureClient(), {
          workspaceId: s.workspaceId,
          createdByUserId: s.owner.userId,
          name: uniqueBoardName(),
        }),
      );
    }
    const socket = await connectSocket({ token: s.owner.token });
    for (const id of boards.slice(0, MAX_SUBSCRIPTIONS_PER_SOCKET - 1)) {
      await ask(socket, 'subscribe', { scope: 'board', id });
    }
    const acks = await Promise.all(
      boards
        .slice(MAX_SUBSCRIPTIONS_PER_SOCKET - 1)
        .map((id) => ask(socket, 'subscribe', { scope: 'board', id })),
    );
    expect(acks.filter((ack) => ack.ok)).toHaveLength(1);
    expect(acks.filter((ack) => !ack.ok)).toEqual([
      { ok: false, code: 'RATE_LIMITED' },
      { ok: false, code: 'RATE_LIMITED' },
      { ok: false, code: 'RATE_LIMITED' },
    ]);
  });

  it('refuses the sixty-first message in a window, subscribe and unsubscribe alike', async () => {
    const s = await sharedScene();
    const socket = await connectSocket({ token: s.owner.token });
    const message = { scope: 'board', id: s.boardId };
    for (let n = 0; n < 60; n += 1) {
      expect(await ask(socket, n % 2 === 0 ? 'unsubscribe' : 'subscribe', message)).toMatchObject({
        ok: true,
      });
    }
    for (const event of ['subscribe', 'unsubscribe']) {
      expect(await ask(socket, event, message)).toEqual({ ok: false, code: 'RATE_LIMITED' });
    }
    // The count is per socket: another socket of the same account is not limited.
    const other = await connectSocket({ token: s.owner.token });
    expect(await ask(other, 'subscribe', message)).toEqual({ ok: true });
  });
});

describe('the log', () => {
  it('holds no cookie, token, title or name', () => {
    expectNoSecretLogged();
  });
});

// Last: it closes the application, and the spec's own afterAll closes it again.
describe('shutdown (System Design §6.1)', () => {
  it('disconnects every client before the database pool closes', async () => {
    const s = await scene();
    const sockets = [
      await connectSocket({ token: s.owner.token }),
      await connectSocket({ token: s.owner.token, transport: 'polling' }),
    ];
    const order: string[] = [];
    const gateway = appGet(RealtimeGateway);
    const prisma = appGet(PrismaService);
    const closeSockets = gateway.onModuleDestroy.bind(gateway);
    const closePool = prisma.onModuleDestroy.bind(prisma);
    jest.spyOn(gateway, 'onModuleDestroy').mockImplementation(async () => {
      order.push('sockets');
      await closeSockets();
      order.push('sockets closed');
    });
    jest.spyOn(prisma, 'onModuleDestroy').mockImplementation(async () => {
      order.push('pool');
      await closePool();
    });
    const gone = sockets.map((socket) => closed(socket));
    await closeApp();
    await Promise.all(gone);
    expect(order).toEqual(['sockets', 'sockets closed', 'pool']);
    expect(sockets.every((socket) => socket.disconnected)).toBe(true);
  });
});
