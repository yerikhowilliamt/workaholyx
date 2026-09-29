import type { INestApplication } from '@nestjs/common';
import { Logger } from 'nestjs-pino';
import type { Logger as PinoLogger } from 'pino';

import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { ROOT_LOGGER } from '../logging/logging.module.js';
import { createRequestContextMiddleware } from './request-context.js';

/**
 * Process-level HTTP setup shared by main.ts and the tests: structured logging
 * for Nest's own logs and the request context middleware. Call it before
 * `listen`/`init`: middleware registered here runs before the body parser,
 * which Nest mounts during `init`.
 */
export function configureHttpApp(app: INestApplication): void {
  app.useLogger(app.get(Logger));
  const environment = app.get<Environment>(ENVIRONMENT);
  app.use(
    createRequestContextMiddleware(
      app.get<PinoLogger>(ROOT_LOGGER),
      environment.trustedProxyAddresses,
    ),
  );
}
