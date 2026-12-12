// The periodic check of every socket (System Design §6.2, §8.2) on real PostgreSQL and
// real Socket.IO clients. The interval is overridden through the AppConfig values, so
// a test waits for an event and never for a fixed time; most tests call `sweep()` themselves, which
// is the same pass the timer runs.
import type { RealtimeScope, SubscriptionRevoked } from '@workaholyx/contracts';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { PrismaService } from '../../src/common/database/prisma.service';
import { AppConfig } from '../../src/common/config/config.module';
import { ApiLogger } from '../../src/common/logging/logger.module';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway';
import { SESSION_TOUCH_INTERVAL_SECONDS } from '../../src/modules/identity/sessions';
import { nextPassDelay, RealtimeReauthorization } from '../../src/modules/realtime/reauthorization';
import { RevocationCounter } from '../../src/modules/realtime/subscription-access';
import { api, cookie, NEW_PASSWORD, newSession, PASSWORD } from '../support/accounts-app';
import { insertBoard, insertCard } from '../support/fixtures';
import {
  appGet,
  as,
  closeApp,
  fixtureClient,
  logged,
  logMark,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  uniqueBoardName,
  verifierOf,
  workspaceActorIn,
} from '../support/governance-app';
import {
  ask,
  closeSockets,
  closed,
  connectSocket,
  deliveredTo,
  refusedWith,
} from '../support/sockets';

jest.setTimeout(60_000);

setupGovernanceApp({
  values: { ...CONFIGURED_VALUES, realtimeReauthorizationIntervalSeconds: 1 },
});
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
    title: recordSecret('Reauthorization card'),
  });
  const member = await workspaceActorIn(base.workspaceId, base.organizationId, 'workspace member');
  return { ...base, boardId, cardId, member };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const rooms = (s: Scene): Record<RealtimeScope, string> => ({
  organization: s.organizationId,
  workspace: s.workspaceId,
  board: s.boardId,
  card: s.cardId,
});
const roomNames = (s: Scene): string[] =>
  Object.entries(rooms(s)).map(([scope, id]) => `${scope}:${id}`);

/** A connected socket in the four rooms, with the `subscription.revoked` events it gets. */
async function subscribed(who: { token: string; userId: string }, s: Scene) {
  const socket = await connectSocket({ token: who.token });
  const revoked: SubscriptionRevoked[] = [];
  socket.on('subscription.revoked', (event: SubscriptionRevoked) => revoked.push(event));
  for (const [scope, id] of Object.entries(rooms(s))) {
    expect(await ask(socket, 'subscribe', { scope, id })).toEqual({ ok: true });
  }
  return { socket, userId: who.userId, revoked };
}

/** The member's workspace episode ended in the database only: no command, no revocation. */
const endWorkspaceEpisode = (episodeId: string | null) =>
  fixtureClient().query(
    `UPDATE workspace_memberships
        SET status = 'ENDED', end_reason = 'REMOVED', ended_at = now(), updated_at = now()
      WHERE id = $1`,
    [episodeId],
  );

const sweep = (): Promise<void> => appGet(RealtimeReauthorization).sweep();

describe('the rooms', () => {
  it('leaves, within one interval and without any command, the rooms a membership no longer allows', async () => {
    const s = await scene();
    const member = await subscribed(s.member, s);
    const third = new Promise<void>((resolve) => {
      member.socket.on('subscription.revoked', () => {
        if (member.revoked.length === 3) resolve();
      });
    });

    await endWorkspaceEpisode(s.member.workspaceEpisodeId);
    await third; // the timer's own pass, no call from the test

    expect(member.revoked.map(({ scope }) => scope).sort()).toEqual(['board', 'card', 'workspace']);
    expect(await deliveredTo(member.socket, member.userId, roomNames(s))).toEqual([
      `organization:${s.organizationId}`,
    ]);
  });

  it('leaves a socket whose rooms all still pass untouched, while another socket loses its rooms', async () => {
    const s = await scene();
    const kept = await subscribed(s.owner, s);
    const lost = await subscribed(s.member, s);

    await endWorkspaceEpisode(s.member.workspaceEpisodeId);
    await sweep();
    await deliveredTo(lost.socket, lost.userId, []);
    await deliveredTo(kept.socket, kept.userId, []);

    expect(lost.revoked).toHaveLength(3);
    expect(kept.revoked).toEqual([]);
    expect(await deliveredTo(kept.socket, kept.userId, roomNames(s))).toEqual(roomNames(s));
  });

  it('leaves the rooms and the sockets as they are when a pass cannot read the database, and logs the pass once', async () => {
    const s = await scene();
    const member = await subscribed(s.member, s);
    const owner = await subscribed(s.owner, s);
    const mark = logMark();
    const unreadable = jest
      .spyOn(appGet(PrismaService), '$queryRaw')
      .mockRejectedValue(new Error('unreadable'));

    await sweep();
    unreadable.mockRestore();

    expect(member.socket.connected).toBe(true);
    expect(owner.socket.connected).toBe(true);
    expect(member.revoked).toEqual([]);
    // Two sockets failed, one line.
    expect(logged('realtime.reauthorization_failed', mark)).toHaveLength(1);
    expect(logged('realtime.reauthorization_failed', mark)[0]).toMatchObject({
      source: 'sweep',
      sockets: 2,
    });
    expect(await deliveredTo(member.socket, member.userId, roomNames(s))).toEqual(roomNames(s));
  });
});

describe('the session and the email', () => {
  it('disconnects a socket whose session was revoked by logout, and the next handshake is refused', async () => {
    const s = await scene();
    const socket = await connectSocket({ token: s.member.token });
    const events: string[] = [];
    socket.onAny((event: string) => events.push(event));
    const gone = closed(socket);

    await as(s.member.token).post('/auth/logout').expect(204);
    await sweep();

    expect(await gone).toBe('io server disconnect');
    // The contract has no event for it: the client learns at its next handshake.
    expect(events).toEqual([]);
    await expect(refusedWith({ token: s.member.token })).resolves.toBe('UNAUTHENTICATED');
  });

  it('disconnects a socket whose session has been idle past the idle lifetime', async () => {
    const s = await scene();
    const socket = await connectSocket({ token: s.member.token });
    const gone = closed(socket);

    await fixtureClient().query(
      `UPDATE sessions SET last_seen_at = now() - ($2::integer + 60) * interval '1 second'
        WHERE token_verifier = $1`,
      [verifierOf(s.member.token), CONFIGURED_VALUES.sessions.idleExpirySeconds],
    );
    await sweep();

    expect(await gone).toBe('io server disconnect');
  });

  it('disconnects the sockets of the sessions a password change revoked and keeps the one that changed it', async () => {
    const s = await scene();
    const other = await newSession(s.member.email);
    const revoked = await connectSocket({ token: s.member.token });
    const kept = await connectSocket({ token: other });
    const gone = closed(revoked);

    await api()
      .put('/me/password')
      .set('Cookie', cookie(other))
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(204);
    await sweep();

    expect(await gone).toBe('io server disconnect');
    expect(kept.connected).toBe(true);
  });

  it('disconnects a socket whose session has expired', async () => {
    const s = await scene();
    const socket = await connectSocket({ token: s.member.token });
    const gone = closed(socket);

    await fixtureClient().query(
      `UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_verifier = $1`,
      [verifierOf(s.member.token)],
    );
    await sweep();

    expect(await gone).toBe('io server disconnect');
  });

  it('disconnects a socket whose email is no longer verified', async () => {
    const s = await scene();
    const socket = await connectSocket({ token: s.member.token });
    const gone = closed(socket);

    await fixtureClient().query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [
      s.member.userId,
    ]);
    await sweep();

    expect(await gone).toBe('io server disconnect');
    // The handshake that follows names the cause, so a client can tell it from a sign-out.
    await expect(refusedWith({ token: s.member.token })).resolves.toBe('EMAIL_NOT_VERIFIED');
  });

  it('gives the account slots of the sockets it disconnected back', async () => {
    const s = await scene();
    const sockets = [];
    for (let i = 0; i < 10; i += 1) sockets.push(await connectSocket({ token: s.member.token }));
    await expect(refusedWith({ token: s.member.token })).resolves.toBe('RATE_LIMITED');
    await fixtureClient().query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [
      s.member.userId,
    ]);
    await sweep();
    await Promise.all(sockets.map((socket) => closed(socket)));
    await fixtureClient().query('UPDATE users SET email_verified_at = now() WHERE id = $1', [
      s.member.userId,
    ]);

    // Ten again are admitted, and an eleventh is refused: the slots were counted back, no more.
    for (let i = 0; i < 10; i += 1) await connectSocket({ token: s.member.token });
    await expect(refusedWith({ token: s.member.token })).resolves.toBe('RATE_LIMITED');
  });

  it('does not touch the session: an open socket is not activity', async () => {
    const s = await scene();
    await connectSocket({ token: s.member.token });
    const lastSeen = () =>
      fixtureClient().query<{ seen: Date; expires: Date }>(
        'SELECT last_seen_at AS seen, expires_at AS expires FROM sessions WHERE token_verifier = $1',
        [verifierOf(s.member.token)],
      );
    // Older than the age at which a request would move it, or a touch could not be seen.
    await fixtureClient().query(
      `UPDATE sessions SET last_seen_at = now() - ($2::integer + 3600) * interval '1 second'
        WHERE token_verifier = $1`,
      [verifierOf(s.member.token), SESSION_TOUCH_INTERVAL_SECONDS],
    );
    const before = (await lastSeen()).rows[0];

    await sweep();

    expect((await lastSeen()).rows[0]).toEqual(before);
  });
});

describe('the timer', () => {
  // A second instance's timers wait between 6 and 7.123 s here: the application's own timer
  // waits one second at most and no other timer of the process waits that long. A timer outside
  // the range is left to the real clock.
  const INTERVAL_SECONDS = 7.123;
  const INTERVAL_MS = INTERVAL_SECONDS * 1000;
  const CAPTURED_FROM_MS = 6000;

  /**
   * A second instance on the application's own parts, with its own interval, and a way to
   * fire its timer by hand. Only a timer of that interval is captured: the application's own
   * (one second) keeps running on the real clock, so no fake clock is installed.
   */
  function another() {
    const reauthorization = new RealtimeReauthorization(
      appGet(RealtimeGateway),
      appGet(RevocationCounter),
      appGet(PrismaService),
      new AppConfig(appGet(AppConfig).env, {
        ...CONFIGURED_VALUES,
        realtimeReauthorizationIntervalSeconds: INTERVAL_SECONDS,
      }),
      appGet(ApiLogger),
    );
    const real = globalThis.setTimeout;
    const timers: { fire: () => void; handle: NodeJS.Timeout; delay: number }[] = [];
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback: () => void, delay?: number, ...args: unknown[]) => {
        if (delay === undefined || delay <= CAPTURED_FROM_MS || delay > INTERVAL_MS)
          return Reflect.apply(real, globalThis, [callback, delay, ...args]) as NodeJS.Timeout;
        const handle = { unref: () => handle } as unknown as NodeJS.Timeout;
        timers.push({ fire: callback, handle, delay });
        return handle;
      });
    const cleared = jest.spyOn(globalThis, 'clearTimeout');
    return { reauthorization, timers, cleared };
  }
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  it('schedules the next pass only after the running one has ended', async () => {
    const { reauthorization, timers } = another();
    const gate = Promise.withResolvers<undefined>();
    const pass = jest.spyOn(reauthorization, 'sweep').mockImplementation(() => gate.promise);

    reauthorization.onApplicationBootstrap();
    expect(timers).toHaveLength(1);
    timers[0]?.fire();
    await turn();
    expect(pass).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(1); // the pass is still running

    gate.resolve(undefined);
    await turn();
    expect(timers).toHaveLength(2);
    await reauthorization.onModuleDestroy();
  });

  it('starts the next pass one interval after the last one began, not after it ended', async () => {
    const { reauthorization, timers } = another();
    const gate = Promise.withResolvers<undefined>();
    jest.spyOn(reauthorization, 'sweep').mockImplementation(() => gate.promise);
    // The pass "takes" half a second without the test waiting for it.
    const clock = performance.now.bind(performance);
    let skipped = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => clock() + skipped);

    reauthorization.onApplicationBootstrap();
    timers[0]?.fire();
    await turn();
    skipped = 500;
    gate.resolve(undefined);
    await turn();

    expect(timers).toHaveLength(2);
    expect(timers[1]?.delay).toBeLessThanOrEqual(INTERVAL_MS - 500);
    expect(timers[1]?.delay).toBeGreaterThan(CAPTURED_FROM_MS);
    await reauthorization.onModuleDestroy();
  });

  it('waits only what is left of the interval, and nothing after a pass that took longer', () => {
    expect(nextPassDelay(30_000, 2_000)).toBe(28_000);
    expect(nextPassDelay(30_000, 30_000)).toBe(0);
    expect(nextPassDelay(30_000, 45_000)).toBe(0);
  });

  it('still logs the sockets that failed in a pass that shutdown cut short', async () => {
    const s = await scene();
    await subscribed(s.member, s);
    await subscribed(s.owner, s);
    const { reauthorization } = another();
    const mark = logMark();
    // The first socket fails while the module is being stopped: the second one is never checked.
    jest.spyOn(appGet(PrismaService), '$queryRaw').mockImplementationOnce((() => {
      void reauthorization.onModuleDestroy();
      return Promise.reject(new Error('unreadable'));
    }) as never);

    await reauthorization.sweep();

    expect(logged('realtime.reauthorization_failed', mark)).toHaveLength(1);
    expect(logged('realtime.reauthorization_failed', mark)[0]).toMatchObject({ sockets: 1 });
  });

  it('clears the pending timer when it stops', async () => {
    const { reauthorization, timers, cleared } = another();
    jest.spyOn(reauthorization, 'sweep').mockResolvedValue(undefined);

    reauthorization.onApplicationBootstrap();
    await reauthorization.onModuleDestroy();

    expect(cleared).toHaveBeenCalledWith(timers[0]?.handle);
  });

  it('does not finish stopping until the pass that is running has ended, and then schedules nothing', async () => {
    const { reauthorization, timers } = another();
    const gate = Promise.withResolvers<undefined>();
    jest.spyOn(reauthorization, 'sweep').mockImplementation(() => gate.promise);

    reauthorization.onApplicationBootstrap();
    timers[0]?.fire();
    await turn();
    let stopped = false;
    const stopping = reauthorization.onModuleDestroy().then(() => {
      stopped = true;
    });
    await turn();
    expect(stopped).toBe(false);

    gate.resolve(undefined);
    await stopping;
    expect(stopped).toBe(true);
    expect(timers).toHaveLength(1);
  });
});

// Last: it closes the application, and the spec's own afterAll closes it again.
describe('shutdown', () => {
  it('stops the timer and waits for a pass that is running before the database pool closes', async () => {
    const s = await scene();
    await connectSocket({ token: s.member.token });
    const order: string[] = [];
    const started = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const reauthorization = appGet(RealtimeReauthorization);
    const passes = jest.spyOn(reauthorization, 'sweep').mockImplementation(async () => {
      started.resolve(undefined);
      await gate.promise;
      order.push('pass ended');
    });
    const prisma = appGet(PrismaService);
    const closePool = prisma.onModuleDestroy.bind(prisma);
    jest.spyOn(prisma, 'onModuleDestroy').mockImplementation(async () => {
      order.push('pool');
      await closePool();
    });

    const scheduled = jest.spyOn(globalThis, 'setTimeout');
    await started.promise; // the timer started a pass, and it is held
    // The pass is released once the module has begun to stop: one that ends before is not the case
    // this test is about.
    const stopping = Promise.withResolvers<undefined>();
    const stop = reauthorization.onModuleDestroy.bind(reauthorization);
    jest.spyOn(reauthorization, 'onModuleDestroy').mockImplementation(() => {
      const stopped = stop();
      stopping.resolve(undefined);
      return stopped;
    });
    const closing = closeApp();
    await stopping.promise;
    gate.resolve(undefined);
    await closing;
    // A pass the timer started after the close would be a second call.
    expect(passes).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['pass ended', 'pool']);
    // The pass that ended during the close did not schedule the next one.
    expect(scheduled.mock.calls.filter(([, delay]) => delay === 1000)).toEqual([]);
    expect(appGet(RealtimeGateway).server.sockets.sockets.size).toBe(0);
  });
});
