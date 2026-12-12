import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { ErrorCode } from '@workaholyx/contracts';
import type { ExtendedError, Socket } from 'socket.io';
import type { AppConfig } from '../../common/config/config.module';
import type { PrismaService } from '../../common/database/prisma.service';
import { declareRateLimit, ipKey, type RateLimiter } from '../../common/http/rate-limit';
import type { ApiLogger } from '../../common/logging/logger.module';
import { normalizeAddress } from '../../common/middleware/request-id.middleware';
import { readSessionToken } from '../identity/session.guard';
import { findSession, touchSession } from '../identity/sessions';

// Limits of the socket (System Design §7.1): in memory per process like every rate limit, module
// constants and not System Design §6.2 values; V-13 measures them. A screen needs about five
// subscriptions, so none of these touches normal use.

/** Connection attempts per client address, counted before the session lookup. */
export const CONNECT_LIMIT = declareRateLimit({
  name: 'realtime.connect',
  limit: 60,
  windowSeconds: 60,
});
/** Open sockets of one account in this process. */
export const MAX_SOCKETS_PER_ACCOUNT = 10;

/** What the handshake leaves on `socket.data` of an admitted socket. */
export interface SocketData {
  readonly userId: string;
}

/** The account of an admitted socket. */
export const userIdOf = (socket: Socket): string => (socket.data as SocketData).userId;

/** The room of one account: where its notification signals go. No message can name it. */
export const ownRoom = (userId: string): string => `user:${userId}`;

// Same rule as OriginGuard, which a socket never reaches: the handshake is the one place a socket
// is admitted. An absent header passes; an unknown value or a repeated header is refused.
const ACCEPTED_FETCH_SITES = new Set(['same-origin', 'none']);

function foreignOrigin(headers: IncomingHttpHeaders, publicOrigin: string): boolean {
  const { origin } = headers;
  const site = headers['sec-fetch-site'];
  return (
    (origin !== undefined && origin !== publicOrigin) ||
    (site !== undefined && (typeof site !== 'string' || !ACCEPTED_FETCH_SITES.has(site)))
  );
}

/**
 * The client address the limit keys on, decided as Express decides `req.ip`: the peer, unless
 * the peer is a trusted proxy, then the first address from the right of X-Forwarded-For that is
 * not one (the leftmost when all are). Anything an untrusted peer sends there is ignored.
 */
export function clientAddress(
  request: IncomingMessage,
  trusted: ReadonlySet<string>,
): string | undefined {
  const peer = request.socket.remoteAddress;
  if (peer === undefined || !trusted.has(normalizeAddress(peer))) return peer;
  const forwarded = request.headers['x-forwarded-for'];
  const chain = (typeof forwarded === 'string' ? forwarded.split(',') : [])
    .map((address) => address.trim())
    .filter((address) => address !== '');
  return chain.findLast((address) => !trusted.has(normalizeAddress(address))) ?? chain[0] ?? peer;
}

function refusal(code: ErrorCode): ExtendedError {
  return Object.assign(new Error(code), { data: { code } });
}

export interface HandshakeDeps {
  readonly prisma: PrismaService;
  readonly config: AppConfig;
  readonly limiter: RateLimiter;
  readonly logger: ApiLogger;
  /** Open sockets per account ID in this process; the handshake counts a socket in and out. */
  readonly sockets: Map<string, number>;
}

/**
 * `socket.handshake` is what the Redis adapter sends to any process that asks for the sockets of
 * the others (`fetchSockets`), and its headers are the request's, session cookie included, so
 * every client of the same Redis could read every user's session. The handshake gets a copy
 * without the cookie; `socket.request.headers` keeps it for the periodic check, which reads the
 * session again, and for nothing that leaves the process.
 */
function withoutCookie(socket: Socket): void {
  socket.handshake.headers = Object.fromEntries(
    Object.entries(socket.handshake.headers).filter(([name]) => name !== 'cookie'),
  );
}

/**
 * The `io.use` middleware that admits a socket, in this order: the origin rule, the
 * connection-attempt limit, the session cookie, a verified email, the per-account socket limit.
 * A refusal is a `connect_error` whose `message` and `data.code` are the code, and one
 * `realtime.handshake_refused` line that holds the code and nothing of the request. An admitted
 * socket carries `data.userId`; its slot in `sockets` is released when its connection closes.
 */
export function createHandshake(
  deps: HandshakeDeps,
): (socket: Socket, next: (error?: ExtendedError) => void) => void {
  const { prisma, config, limiter, logger, sockets } = deps;
  const trusted: ReadonlySet<string> = new Set(config.env.trustedProxyAddresses);

  async function admit(socket: Socket): Promise<void> {
    const { request } = socket;
    if (foreignOrigin(request.headers, config.env.publicOrigin)) throw refusal('FORBIDDEN');
    try {
      limiter.consume(
        CONNECT_LIMIT.name,
        ipKey(clientAddress(request, trusted)),
        CONNECT_LIMIT.limit,
        CONNECT_LIMIT.windowSeconds,
      );
    } catch {
      throw refusal('RATE_LIMITED');
    }
    const token = readSessionToken(request.headers.cookie);
    withoutCookie(socket);
    const session = token === null ? null : await findSession(prisma, config, token);
    if (session === null) throw refusal('UNAUTHENTICATED');
    // Once, as the HTTP guard does; the periodic check of B9.3 touches nothing.
    await touchSession(prisma, config, session.sessionId);
    if (!session.emailVerified) throw refusal('EMAIL_NOT_VERIFIED');

    // A connection that closed during the awaits above emits no second `close` and Socket.IO
    // drops the socket without a `disconnect`, so nothing would give its slot back: count none.
    // The state is set before `close` is emitted, so this check and the listener below cannot be
    // separated by a close.
    if (socket.conn.readyState !== 'open') return;

    // From here no await: the check and the count are one step, so concurrent handshakes of one
    // account cannot all pass the limit.
    const open = sockets.get(session.userId) ?? 0;
    if (open >= MAX_SOCKETS_PER_ACCOUNT) throw refusal('RATE_LIMITED');
    sockets.set(session.userId, open + 1);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const left = (sockets.get(session.userId) ?? 1) - 1;
      if (left <= 0) sockets.delete(session.userId);
      else sockets.set(session.userId, left);
    };
    // The engine connection can close before the socket is ever connected, which emits no
    // `disconnect`; its close event always fires.
    socket.conn.once('close', release);
    socket.once('disconnect', release);
    socket.data = { userId: session.userId } satisfies SocketData;
  }

  return (socket, next) => {
    admit(socket).then(
      () => {
        next();
      },
      (error: unknown) => {
        const { data } = error as { data?: { code?: ErrorCode } };
        const code = data?.code ?? 'INTERNAL_ERROR';
        logger.write('warn', { event: 'realtime.handshake_refused', code }, 'Socket refused');
        next(data?.code === undefined ? refusal('INTERNAL_ERROR') : (error as ExtendedError));
      },
    );
  };
}
