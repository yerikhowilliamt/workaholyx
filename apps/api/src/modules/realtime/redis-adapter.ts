import { Global, Injectable, Module } from '@nestjs/common';
import { createClient } from '@redis/client';
import { createAdapter } from '@socket.io/redis-adapter';
import { AppConfig } from '../../common/config/config.module';
import { REALTIME_CHECK } from '../../common/health/health.service';
import { ApiLogger } from '../../common/logging/logger.module';

const noop = (): void => undefined;

/**
 * The adapter calls these without awaiting or catching them, so a call that fails (the link is
 * down, or the client is closed at shutdown) would end the process as an unhandled rejection.
 * The call still returns its promise; only the rejection nobody reads is marked as handled, and
 * `seen` gets each call so that a caller can look at its result (`RedisLink.failureOf`).
 */
function ignoreRejections(
  client: object,
  names: readonly string[],
  seen?: (call: Promise<unknown>) => void,
): void {
  const target = client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of names) {
    const original = target[name];
    if (original === undefined) throw new Error(`The Redis client has no ${name}.`);
    target[name] = (...args) => {
      const call = original.apply(client, args);
      call.catch(noop);
      seen?.(call);
      return call;
    };
  }
}

/**
 * A link that stalls with its connection still open (a paused Redis, a network that drops packets
 * without a reset) raises no error by itself, and the client has no default limit for a command
 * that was written and never answered: the send would wait for ever and leave no log line. A
 * ping every `PING_INTERVAL_MS` keeps a healthy link from looking idle, and a socket that gets
 * nothing back for `SOCKET_TIMEOUT_MS` is closed, which rejects the pending sends and starts a
 * reconnect.
 */
const PING_INTERVAL_MS = 2_000;
export const SOCKET_TIMEOUT_MS = 5_000;

function newClients(url: string) {
  const socket = {
    reconnectStrategy: (retries: number) => Math.min((retries + 1) * 100, 2_000),
    socketTimeout: SOCKET_TIMEOUT_MS,
  };
  const options = { url, socket, pingInterval: PING_INTERVAL_MS };
  return {
    pub: createClient({ ...options, disableOfflineQueue: true }),
    sub: createClient(options),
  };
}

/**
 * A subscribe that was sent and then lost with its connection is rejected, and the client does not
 * restore a subscription that never succeeded, so the adapter, which asks once, would stay deaf
 * for good. The call is made again each time the client is ready, until it succeeds or the client
 * is closed; a subscription that did succeed is restored by the client itself.
 */
function resubscribeUntilDone(client: object, names: readonly string[]): void {
  const target = client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>> & {
    isOpen: boolean;
    once(event: 'ready', listener: () => void): void;
  };
  for (const name of names) {
    const original = target[name];
    if (original === undefined) throw new Error(`The Redis client has no ${name}.`);
    const call = (args: unknown[]): Promise<unknown> => {
      const sent = original.apply(client, args);
      sent.catch(() => {
        if (target.isOpen) {
          target.once('ready', () => {
            void call(args);
          });
        }
      });
      return sent;
    };
    target[name] = (...args) => call(args);
  }
}

/**
 * The link to Redis that carries realtime signals between API processes (System Design §8.2,
 * ADR-0006); it exists only when `REDIS_URL` is set, otherwise one process uses Socket.IO's
 * in-memory adapter. Losing Redis costs cross-process delivery, never a committed write.
 *
 * The publishing client has no offline queue: a send while the link is down fails at once instead
 * of being delivered late, because a late signal is stale and the revision probe repairs a lost
 * one. The subscribing client keeps its queue, so the API starts while Redis is down and joins
 * its channels when Redis answers. Clients reconnect by themselves.
 */
@Injectable()
export class RedisLink {
  private readonly clients: ReturnType<typeof newClients> | undefined;
  private reported: 'up' | 'down' | undefined;
  /** The sends made inside a running `failureOf`. */
  private collecting: Promise<unknown>[] | undefined;

  constructor(
    config: AppConfig,
    private readonly logger: ApiLogger,
  ) {
    const url = config.env.redisUrl;
    if (url === undefined) return;
    const { pub, sub } = newClients(url);
    ignoreRejections(pub, ['publish'], (call) => this.collecting?.push(call));
    resubscribeUntilDone(sub, ['subscribe', 'pSubscribe']);
    ignoreRejections(sub, ['unsubscribe', 'pUnsubscribe']);
    for (const client of [pub, sub]) {
      for (const event of ['ready', 'end', 'error', 'reconnecting']) {
        // Without an `error` listener the client throws it; the state change is logged instead.
        client.on(event, () => {
          this.update(event === 'ready');
        });
      }
      // A rejected first connect only means the client was closed before Redis answered.
      void client.connect().catch(noop);
    }
    this.clients = { pub, sub };
  }

  get configured(): boolean {
    return this.clients !== undefined;
  }

  /** Both clients are connected. Always true without Redis, which has nothing to lose. */
  get isUp(): boolean {
    return this.clients === undefined || (this.clients.pub.isReady && this.clients.sub.isReady);
  }

  /**
   * Runs `send`, which emits through the adapter, and resolves to the error of the first send that
   * Redis or the client rejected, or to `undefined` when every send went out; always `undefined`
   * without Redis. The adapter publishes in the same tick it is called and never reports the
   * outcome, so this is the only way to log a failed send by what happened to it and not by what
   * the link looked like a moment before: a half-open connection or a command Redis refuses
   * leaves the link counted as up. A throw of `send` itself reaches the caller.
   */
  failureOf(send: () => void): Promise<unknown> {
    const calls: Promise<unknown>[] = [];
    this.collecting = calls;
    try {
      send();
    } finally {
      this.collecting = undefined;
    }
    return Promise.all(calls).then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  /** The adapter for the Socket.IO server; call only when `configured`. */
  adapter(): ReturnType<typeof createAdapter> {
    if (this.clients === undefined) throw new Error('Redis is not configured.');
    return createAdapter(this.clients.pub, this.clients.sub);
  }

  /** Resolves when Redis answers; rejects at once when the link is down. */
  async ping(): Promise<void> {
    if (this.clients === undefined || !this.isUp) throw new Error('The Redis link is down.');
    await this.clients.pub.ping();
  }

  /** Closes both clients. Call it after the Socket.IO server has closed its adapter. */
  close(): void {
    this.clients?.pub.destroy();
    this.clients?.sub.destroy();
  }

  /**
   * One line per change of state, never one per reconnect attempt. At start the first client to
   * become ready is not a `down`: the other one is still connecting.
   */
  private update(becameReady: boolean): void {
    const state = this.isUp ? 'up' : 'down';
    if (state === this.reported) return;
    if (this.reported === undefined && state === 'down' && becameReady) return;
    this.reported = state;
    this.logger.write(
      state === 'up' ? 'info' : 'warn',
      { event: 'realtime.redis', state },
      'Realtime Redis link changed',
    );
  }
}

@Global()
@Module({
  providers: [RedisLink, { provide: REALTIME_CHECK, useExisting: RedisLink }],
  exports: [RedisLink, REALTIME_CHECK],
})
export class RedisLinkModule {}
