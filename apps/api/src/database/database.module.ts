import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';

import { ENVIRONMENT } from '../config/config.module.js';
import type { Environment } from '../config/environment.js';
import { createPrismaClient, type PrismaClient } from './prisma-client.js';

/** Injection token for the process's one `PrismaClient`. */
export const PRISMA_CLIENT = Symbol('PRISMA_CLIENT');

class DatabaseShutdown implements OnApplicationShutdown {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: PrismaClient) {}

  async onApplicationShutdown(): Promise<void> {
    await this.prisma.$disconnect();
  }
}

/** A connection attempt that takes longer fails, so a hung server cannot block shutdown. */
export const CONNECTION_TIMEOUT_MS = 5_000;

/**
 * The PrismaClient of the API and the worker. It connects lazily, on the first
 * query, so a process starts (and reports not ready) while PostgreSQL is down.
 */
@Global()
@Module({
  providers: [
    {
      provide: PRISMA_CLIENT,
      inject: [ENVIRONMENT],
      useFactory: (environment: Environment) =>
        createPrismaClient(environment.databaseUrl, {
          connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
        }),
    },
    DatabaseShutdown,
  ],
  exports: [PRISMA_CLIENT],
})
export class DatabaseModule {}
