// Socket.IO clients for the realtime specs: a client with a session cookie and an Origin, the
// code a refused handshake carries, an emit that waits for its ack, and a probe that shows which
// rooms delivered to a socket. "Nothing arrived" is proven by a marker sent to the same socket
// after the probe, never by a sleep: Socket.IO delivers to one connection in the order sent.
//
//   const alice = await connectSocket({ token: account.token });
//   await ask(alice, 'subscribe', { scope: 'board', id });          // { ok: true }
//   expect(await deliveredTo(alice, account.userId, [`board:${id}`])).toEqual([`board:${id}`]);
//   await expect(refusedWith({})).resolves.toBe('UNAUTHENTICATED');
import { type Socket, io } from 'socket.io-client';
import type { SubscriptionAck } from '@workaholyx/contracts';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway';
import { ownRoom } from '../../src/modules/realtime/socket-handshake';
import { PUBLIC_ORIGIN, appGet, appPort, cookie } from './accounts-app';

export interface ClientOptions {
  /** The session token to send as the cookie; none sends no cookie. */
  readonly token?: string;
  /** The Origin header; default the application's. `null` sends none. */
  readonly origin?: string | null;
  readonly transport?: 'websocket' | 'polling';
  /** More request headers, such as Sec-Fetch-Site or X-Forwarded-For. */
  readonly headers?: Record<string, string>;
  /** The namespace to join; default the default namespace `/`. */
  readonly namespace?: string;
  /** The base URL of another API process; default the application of this test. */
  readonly url?: string;
}

const opened = new Set<Socket>();
const TIMEOUT_MS = 10_000;

/** Starts a handshake and returns the socket at once, for a test that acts while it is pending. */
export function openSocket(options: ClientOptions): Socket {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.Cookie = cookie(options.token);
  const origin = options.origin === undefined ? PUBLIC_ORIGIN : options.origin;
  if (origin !== null) headers.Origin = origin;
  const socket = io(
    `${options.url ?? `http://127.0.0.1:${String(appPort())}`}${options.namespace ?? ''}`,
    {
      path: '/socket.io/',
      transports: [options.transport ?? 'websocket'],
      extraHeaders: headers,
      forceNew: true,
      reconnection: false,
      timeout: TIMEOUT_MS,
    },
  );
  opened.add(socket);
  return socket;
}

/** The `connect_error` of a refused handshake: its message and the `data.code` it carries. */
type RefusalError = Error & { data?: { code?: string } };

/** A connected socket; rejects with the refusal code of a refused handshake. */
export function connectSocket(options: ClientOptions = {}): Promise<Socket> {
  const socket = openSocket(options);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => {
      resolve(socket);
    });
    socket.once('connect_error', (error: RefusalError) => {
      reject(error);
    });
  });
}

/**
 * The code the handshake is refused with; fails when the socket connects, and when the error's
 * message and `data.code` are not both that code.
 */
export async function refusedWith(options: ClientOptions = {}): Promise<string> {
  try {
    await connectSocket(options);
  } catch (error) {
    const { message, data } = error as RefusalError;
    if (data?.code !== message) {
      throw new Error(`The refusal has message ${message} and code ${String(data?.code)}.`, {
        cause: error,
      });
    }
    return message;
  }
  throw new Error('The handshake was not refused.');
}

/** Emits with an acknowledgement callback and waits for the answer. */
export function ask(socket: Socket, event: string, payload?: unknown): Promise<SubscriptionAck> {
  return socket.timeout(TIMEOUT_MS).emitWithAck(event, payload) as Promise<SubscriptionAck>;
}

/** Waits until the engine connection of `socket` has closed. */
export function closed(socket: Socket): Promise<string> {
  if (socket.disconnected) return Promise.resolve('already closed');
  return new Promise((resolve) => {
    socket.once('disconnect', resolve);
  });
}

/** The server's side: the sockets' rooms and the way to send to one. */
export const realtime = (): RealtimeGateway => appGet(RealtimeGateway);

/**
 * Holds the join of `room` on the server's side of `socket` until `release()`, so a test can
 * commit a change between a subscribe's access check and its join. `reached` resolves when the
 * subscribe has passed its check and asks to join.
 */
export function holdJoin(socket: Socket, room: string) {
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

/**
 * Sends a probe to each room, then a marker to the socket's own room, and returns the rooms
 * whose probe reached the socket before the marker. `userId` is the socket's account.
 */
export async function deliveredTo(
  socket: Socket,
  userId: string,
  rooms: readonly string[],
): Promise<string[]> {
  const got: string[] = [];
  const marker = `marker-${String(Math.random())}`;
  const done = new Promise<void>((resolve) => {
    // A probe of an earlier call can still be in flight; only this call's marker counts.
    const onProbe = (payload: { room: string; marker: string }): void => {
      if (payload.marker === marker) got.push(payload.room);
    };
    const onEnd = (payload: { marker: string }): void => {
      if (payload.marker !== marker) return;
      socket.off('probe', onProbe);
      socket.off('probe-end', onEnd);
      resolve();
    };
    socket.on('probe', onProbe);
    socket.on('probe-end', onEnd);
  });
  const { server } = realtime();
  for (const room of rooms) server.to(room).emit('probe', { room, marker });
  server.to(ownRoom(userId)).emit('probe-end', { marker });
  // A probe that never comes ends the test here, not after the test's own long time limit.
  await Promise.race([
    done,
    new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error('The marker did not arrive.'));
      }, 5_000).unref();
    }),
  ]);
  return got;
}

/** Disconnects every client this spec opened; call it in afterEach. */
export function closeSockets(): void {
  for (const socket of opened) socket.disconnect();
  opened.clear();
}
