import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AppConfig } from '../config/config.module';
import { registerRequestId } from '../middleware/request-id.middleware';

/**
 * The HTTP settings of the API, shared by main.ts and the e2e tests. Call before the app starts.
 *
 * - Only a proxy listed in TRUSTED_PROXY_ADDRESSES may supply the request ID or, through
 *   X-Forwarded-For, the client IP (`req.ip`). With the default empty list, every request gets
 *   a fresh ID and `req.ip` is the socket peer.
 * - No `X-Powered-By` header.
 * - `Cache-Control: no-store` on every response that passes through Express, error envelopes
 *   included, unless a route sets its own.
 */
export function configureApp(app: NestExpressApplication, config: AppConfig): void {
  const trustedProxies = config.env.trustedProxyAddresses;
  // Express matches `::ffff:a.b.c.d` peers against IPv4 entries, as the request ID middleware does.
  app.set('trust proxy', [...trustedProxies]);
  app.disable('x-powered-by');
  registerRequestId(app, { trustedProxies });
  // Set before routing, so a route's own Cache-Control replaces it.
  app.use((_req: IncomingMessage, res: ServerResponse, next: () => void) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
}
