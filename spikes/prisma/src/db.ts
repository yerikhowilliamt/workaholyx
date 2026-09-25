// Prisma clients for the B0.4 spike database (`SPIKE_DATABASE_URL`).
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from './generated/client.js';

export function spikeDatabaseUrl(): string {
  const url = process.env.SPIKE_DATABASE_URL;
  if (url === undefined || url === '') {
    throw new Error('SPIKE_DATABASE_URL is required (see spikes/prisma/README.md)');
  }
  return url;
}

export function createClient(
  url: string = spikeDatabaseUrl(),
  transactionOptions?: { timeout: number; maxWait: number },
): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: url }),
    ...(transactionOptions === undefined ? {} : { transactionOptions }),
  });
}

export type Client = PrismaClient;
