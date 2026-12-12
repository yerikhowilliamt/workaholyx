import { type Server as HttpServer } from 'node:http';
import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import {
  type RealtimeScope,
  type SubscriptionAck,
  subscriptionRequestSchema,
} from '@workaholyx/contracts';
import { Server, type Socket } from 'socket.io';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { declareRateLimit, RateLimitedException, RateLimiter } from '../../common/http/rate-limit';
import { ApiLogger, exceptionDetails } from '../../common/logging/logger.module';
import { RedisLink } from './redis-adapter';
import { refusalOf, RevocationCounter, requireSubscribable } from './subscription-access';
import { createHandshake, ownRoom, userIdOf } from './socket-handshake';

/** Subscriptions one socket may hold (System Design §7.1); a repeated subscribe is not a new one. */
export const MAX_SUBSCRIPTIONS_PER_SOCKET = 20;
/** `subscribe` and `unsubscribe` messages one socket may send. */
export const MESSAGE_LIMIT = declareRateLimit({
  name: 'realtime.message',
  limit: 60,
  windowSeconds: 60,
});
/** Bytes of one message: a scope and an ID are far smaller. */
export const MAX_MESSAGE_BYTES = 4_096;

/** The room of a scope and an ID; signals and subscriptions share it. */
export const roomOf = (scope: RealtimeScope, id: string): string => `${scope}:${id}`;

/**
 * Socket.IO on the API's HTTP server (ADR-0006). Plain Socket.IO and not a Nest
 * gateway: a message then never passes the global guards, pipes and filters, which stay HTTP only,
 * and the server closes in onModuleDestroy, which Nest runs before the hooks of the global
 * DatabaseModule, so every socket is gone before the pool closes (System Design §6.1).
 *
 * Transports are WebSocket and long polling, the default namespace only, no client served and no
 * CORS header: the handshake checks the origin itself. `server` is what the publisher, the
 * revocation and the periodic check send through.
 */
@Injectable()
export class RealtimeGateway implements OnApplicationBootstrap, OnModuleDestroy {
  private io: Server | undefined;
  private readonly sockets = new Map<string, number>();
  private onClusterRevoke: ((userId: string) => void) | undefined;

  constructor(
    private readonly httpAdapter: HttpAdapterHost,
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly limiter: RateLimiter,
    private readonly logger: ApiLogger,
    private readonly revocations: RevocationCounter,
    private readonly redis: RedisLink,
  ) {}

  /** The Socket.IO server; throws before the application has started. */
  get server(): Server {
    if (this.io === undefined) throw new Error('The realtime server has not started.');
    return this.io;
  }

  /**
   * Registers what runs when another API process reports a membership change of an account (the
   * `revoke` message of `RealtimeRevocation`). Set once, before the application starts.
   */
  onRevokeFromOtherProcess(handler: (userId: string) => void): void {
    this.onClusterRevoke = handler;
  }

  onApplicationBootstrap(): void {
    const io = new Server(this.httpAdapter.httpAdapter.getHttpServer() as HttpServer, {
      path: '/socket.io/',
      serveClient: false,
      maxHttpBufferSize: MAX_MESSAGE_BYTES,
      transports: ['polling', 'websocket'],
      // Without REDIS_URL the default in-memory adapter serves the one process.
      ...(this.redis.configured ? { adapter: this.redis.adapter() } : {}),
    });
    // A message from another process's `serverSideEmit`; the payload is checked like any input.
    io.on('revoke', (userId: unknown) => {
      if (typeof userId === 'string') this.onClusterRevoke?.(userId);
    });
    io.use(
      createHandshake({
        prisma: this.prisma,
        config: this.config,
        limiter: this.limiter,
        logger: this.logger,
        sockets: this.sockets,
      }),
    );
    io.on('connection', (socket) => {
      // Synchronous with the connection, so no signal sent after it can miss the room.
      void socket.join(ownRoom(userIdOf(socket)));
      socket.on('subscribe', (...args: unknown[]) => {
        this.onMessage(socket, 'subscribe', args);
      });
      socket.on('unsubscribe', (...args: unknown[]) => {
        this.onMessage(socket, 'unsubscribe', args);
      });
    });
    this.io = io;
  }

  /**
   * Disconnects every socket and closes the engine; the adapter unsubscribes from Redis while it
   * closes, so the Redis clients are destroyed after it. The HTTP server is closed after this by Nest.
   */
  async onModuleDestroy(): Promise<void> {
    await this.io?.close();
    this.redis.close();
  }

  private onMessage(socket: Socket, event: 'subscribe' | 'unsubscribe', args: unknown[]): void {
    const ack = args.at(-1);
    // Without an acknowledgement the client cannot learn the outcome: not a message.
    if (typeof ack !== 'function') return;
    const reply = (answer: SubscriptionAck): void => {
      (ack as (answer: SubscriptionAck) => void)(answer);
    };
    void this.handle(socket, event, args.length > 1 ? args[0] : undefined).then(reply, () => {
      reply({ ok: false, code: 'INTERNAL_ERROR' });
    });
  }

  private async handle(
    socket: Socket,
    event: 'subscribe' | 'unsubscribe',
    payload: unknown,
  ): Promise<SubscriptionAck> {
    try {
      this.limiter.consume(
        MESSAGE_LIMIT.name,
        socket.id,
        MESSAGE_LIMIT.limit,
        MESSAGE_LIMIT.windowSeconds,
      );
    } catch (error) {
      if (error instanceof RateLimitedException) return { ok: false, code: 'RATE_LIMITED' };
      throw error;
    }
    const parsed = subscriptionRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, code: 'VALIDATION_ERROR' };
    const { scope, id } = parsed.data;
    const room = roomOf(scope, id);
    if (event === 'unsubscribe') {
      await socket.leave(room);
      return { ok: true };
    }
    const userId = userIdOf(socket);
    // Read before the check: a revocation that commits after it moves the number (System Design §8.2).
    const revocations = this.revocations.get(userId);
    try {
      await requireSubscribable(this.prisma, scope, id, userId);
    } catch (error) {
      if (error instanceof ApiException) {
        // A refusal is also the socket's state: a room it still holds (its revocation never
        // reached this process) is left, as `checkAgain` does, so the ack can be trusted.
        await socket.leave(room);
        return { ok: false, code: error.code };
      }
      this.logger.write(
        'error',
        { event: 'realtime.subscribe_failed', scope, error: exceptionDetails(error) },
        'Subscribe failed',
      );
      return { ok: false, code: 'INTERNAL_ERROR' };
    }
    // Counted and joined in one step, after the await: concurrent subscribes cannot pass together.
    if (!socket.rooms.has(room) && this.subscriptionsOf(socket) >= MAX_SUBSCRIPTIONS_PER_SOCKET) {
      return { ok: false, code: 'RATE_LIMITED' };
    }
    await socket.join(room);
    if (this.revocations.get(userId) !== revocations)
      return this.checkAgain(socket, room, scope, id);
    return { ok: true };
  }

  /**
   * A revocation ran between the check and the join, and may have missed this room because the
   * socket was not in it yet: decide again, and leave the room unless it is allowed. When the
   * answer cannot be read, the room is left too: the client holds no room it was told about.
   */
  private async checkAgain(
    socket: Socket,
    room: string,
    scope: RealtimeScope,
    id: string,
  ): Promise<SubscriptionAck> {
    try {
      const refusal = await refusalOf(this.prisma, scope, id, userIdOf(socket));
      if (refusal === null) return { ok: true };
      await socket.leave(room);
      return { ok: false, code: refusal };
    } catch (error) {
      await socket.leave(room);
      this.logger.write(
        'error',
        { event: 'realtime.subscribe_failed', scope, error: exceptionDetails(error) },
        'Subscribe failed',
      );
      return { ok: false, code: 'INTERNAL_ERROR' };
    }
  }

  private subscriptionsOf(socket: Socket): number {
    let count = 0;
    for (const room of socket.rooms) {
      if (room !== socket.id && room !== ownRoom(userIdOf(socket))) count += 1;
    }
    return count;
  }
}
