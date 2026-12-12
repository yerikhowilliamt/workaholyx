// A TCP proxy between an API process and the Compose Redis that a test can cut and restore, to
// injure one process's link without a Docker command and without touching the other processes
// (System Design §9.2, V-10: drop Redis messages, reconcile missed state). Cutting destroys every
// open connection and destroys each new one at once, so the client sees a closed socket and
// reconnects until `restore()`.
//
//   const proxy = await startRedisProxy();
//   const child = await startApiProcess(url, { REDIS_URL: proxy.url });
//   proxy.cut();      // the process loses Redis
//   proxy.restore();  // its client reconnects by itself
//   proxy.freeze();   // connections stay open and nothing crosses, as with a stalled network
//   proxy.thaw();
//   await proxy.close();
import { connect, createServer, type Server, type Socket } from 'node:net';

const LOOPBACK = '127.0.0.1';

/** The address of the Compose Redis, as the API's own setting would name it. */
export function redisUrl(): string {
  return `redis://${LOOPBACK}:${process.env.REDIS_PORT ?? '56379'}`;
}

export interface RedisProxy {
  /** The address to give an API process as `REDIS_URL`. */
  readonly url: string;
  cut(): void;
  restore(): void;
  /** Keeps every connection open, old and new, and drops what crosses it in both directions. */
  freeze(): void;
  thaw(): void;
  /** Connections destroyed on arrival while the proxy was cut: a client's reconnect attempts. */
  refused(): number;
  /** Connections let through to Redis so far: a client that reconnected has opened more. */
  accepted(): number;
  close(): Promise<void>;
}

export async function startRedisProxy(): Promise<RedisProxy> {
  const target = new URL(redisUrl());
  const open = new Set<Socket>();
  let cut = false;
  let frozen = false;
  let refused = 0;
  let accepted = 0;
  const server: Server = createServer((client) => {
    if (cut) {
      refused += 1;
      client.destroy();
      return;
    }
    accepted += 1;
    const upstream = connect({ host: target.hostname, port: Number(target.port) });
    for (const socket of [client, upstream]) {
      open.add(socket);
      socket.on('close', () => {
        open.delete(socket);
        // One side closing ends the pair, as a real network failure would.
        client.destroy();
        upstream.destroy();
      });
      socket.on('error', () => undefined);
    }
    client.on('data', (data: Buffer) => {
      if (!frozen) upstream.write(data);
    });
    upstream.on('data', (data: Buffer) => {
      if (!frozen) client.write(data);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No port was assigned.');
  return {
    url: `redis://${LOOPBACK}:${String(address.port)}`,
    cut() {
      cut = true;
      for (const socket of open) socket.destroy();
    },
    restore() {
      cut = false;
    },
    freeze() {
      frozen = true;
    },
    thaw() {
      frozen = false;
    },
    refused: () => refused,
    accepted: () => accepted,
    close() {
      for (const socket of open) socket.destroy();
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
