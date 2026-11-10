import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { AppConfig } from '../config/config.module';

/**
 * How long one attempt to open a pool connection may take. An attempt that never completes
 * (a server that accepts and never answers) fails instead of holding a pool slot. pg-pool also
 * applies it to waiting for a free slot when the pool is full.
 */
export const DATABASE_CONNECTION_TIMEOUT_MS = 5_000;

/** Pulls the driver's one-line reason out of a Prisma error, which is multi-line. */
function connectionFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  // Prisma ends the message with "Message: `<driver message>`", for example
  // "Can't reach database server at 127.0.0.1:55432". It names host, port and user,
  // never the password or the full DATABASE_URL.
  const driverMessage = /Message: `([^`]+)`/.exec(error.message)?.[1];
  return driverMessage ?? error.message.trim().split('\n').pop() ?? error.name;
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
      const message = `Cannot connect to the database: ${connectionFailureReason(error)}`;
      this.logger.error(message);
      throw new Error(message, { cause: error });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
