// The one place that constructs a Prisma client. Prisma 7 needs a driver
// adapter; `@prisma/adapter-pg` connects lazily, on the first query.
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../generated/prisma/client.js';

/** node-postgres pool settings that callers may override. */
export interface PoolOptions {
  /** Maximum number of connections in the pool. */
  max?: number;
  /** Milliseconds before an idle connection is closed; `0` keeps it open. */
  idleTimeoutMillis?: number;
  /**
   * Milliseconds a connection attempt may take, handshake included. Without it
   * a server that accepts TCP and never answers leaves the attempt pending
   * forever, and `$disconnect()` (process shutdown) waits for it.
   */
  connectionTimeoutMillis?: number;
}

export function createPrismaClient(databaseUrl: string, pool: PoolOptions = {}): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl, ...pool }),
  });
}

export { PrismaClient };
