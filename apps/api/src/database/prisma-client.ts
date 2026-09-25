// The one place that constructs a Prisma client. Prisma 7 needs a driver
// adapter; `@prisma/adapter-pg` connects lazily, on the first query.
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../generated/prisma/client.js';

export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
}

export { PrismaClient };
