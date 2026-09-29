// Test-only S3 endpoint for fault injection (System Design §9.2: external
// effects). It answers every request the way `mode` says, and counts them.
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';

export type FakeS3Mode =
  /** 200, as MinIO does for an existing bucket. */
  | 'ok'
  | 'forbidden'
  | 'not-found'
  /** 500 with a body full of internal details that must never reach a caller. */
  | 'server-error'
  /** The connection is cut without a response. */
  | 'drop'
  /** The request is never answered. */
  | 'hang';

export const LEAKY_BODY =
  '<Error><Code>InternalError</Code><Message>db-7.internal.example failed for AKIAFAKELEAKEDKEY123</Message></Error>';

export class FakeS3Server {
  mode: FakeS3Mode = 'ok';
  requests: { method: string; url: string }[] = [];
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();

  /** Starts on a free loopback port and returns the endpoint URL. */
  async start(): Promise<string> {
    const server = createServer((request, response) => {
      this.requests.push({ method: request.method ?? '', url: request.url ?? '' });
      switch (this.mode) {
        case 'ok':
          response.writeHead(200).end();
          return;
        case 'forbidden':
          response.writeHead(403).end();
          return;
        case 'not-found':
          response.writeHead(404).end();
          return;
        case 'server-error':
          response.writeHead(500, { 'content-type': 'application/xml' }).end(LEAKY_BODY);
          return;
        case 'drop':
          request.socket.destroy();
          return;
        case 'hang':
          return;
      }
    });
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no TCP address');
    this.server = server;
    return `http://127.0.0.1:${String(address.port)}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    const server = this.server;
    this.server = undefined;
    if (server !== undefined)
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
  }
}
