import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { AppConfig } from '../config/config.module';
import { StartupError } from '../logging/logger.module';

/**
 * How long one attempt to open a pool connection may take. An attempt that never completes
 * (a server that accepts and never answers) fails instead of holding a pool slot. pg-pool also
 * applies it to waiting for a free slot when the pool is full.
 */
export const DATABASE_CONNECTION_TIMEOUT_MS = 5_000;

/** The driver's one-line reason for a failed connection, or `unknown reason`. */
function connectionFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown reason';
  // The driver's own one-line reason, for example "Connection terminated due to connection
  // timeout": Prisma either passes the driver error through or ends its own multi-line message
  // with "Message: `<driver message>`". The driver names host, port and user, never the
  // password or the DATABASE_URL. Other text is not printed: the logger writes this reason.
  const driverMessage = /Message: `([^`\n]+)`/.exec(error.message)?.[1];
  if (driverMessage !== undefined) return driverMessage;
  return /^[^\n]+$/.test(error.message) ? error.message : 'unknown reason';
}

/**
 * The Prisma client for API and worker (B0.11). It connects when the module initializes and
 * disconnects on shutdown. Transactions and row locks go through the transaction helper
 * (B0.14), not through ad hoc calls on this service.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: AppConfig) {
    super({
      adapter: new PrismaPg({
        connectionString: config.env.databaseUrl,
        connectionTimeoutMillis: DATABASE_CONNECTION_TIMEOUT_MS,
      }),
    });
  }

  async onModuleInit(): Promise<void> {
    // With the pg driver adapter, $connect() only creates the pool and opens no connection,
    // so a query is what proves the database is reachable before the app reports ready.
    try {
      await this.$connect();
      await this.$queryRaw`SELECT 1`;
    } catch (error: unknown) {
      const failure = new StartupError(
        `Cannot connect to the database: ${connectionFailureReason(error)}`,
        { cause: error },
      );
      this.logger.error(failure);
      throw failure;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
