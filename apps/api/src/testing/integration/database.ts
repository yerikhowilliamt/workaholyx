// Integration test database of the current Jest worker (real PostgreSQL,
// System Design §9.2). The `integration` project's global setup
// (./harness-databases.mjs) migrates a template database and clones one
// database per Jest worker, `<db>_it_<run>_w<N>`; each test file talks only to
// its worker's database, which ./reset-between-tests.ts empties before every
// test.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createPrismaClient, type PrismaClient } from '../../database/prisma-client.js';

const ROOT_ENV = fileURLToPath(new URL('../../../../../.env', import.meta.url));

/** Set by the global setup; keep in step with PREFIX_VARIABLE in ./harness-databases.mjs. */
const PREFIX_VARIABLE = 'INTEGRATION_DATABASE_PREFIX';

/** Prefix of every database of the current run (`<db>_it_<run>_`). */
export function harnessPrefix(): string {
  const prefix = process.env[PREFIX_VARIABLE];
  if (prefix === undefined || prefix === '') {
    throw new Error(`${PREFIX_VARIABLE} is not set; run through the Jest integration project`);
  }
  return prefix;
}

/** DATABASE_URL with its database replaced by `database`. */
export function withDatabase(database: string): string {
  if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);
  const value = process.env.DATABASE_URL;
  if (value === undefined || value === '') {
    throw new Error('DATABASE_URL is required for integration tests (see .env.example)');
  }
  const url = new URL(value);
  url.pathname = `/${database}`;
  return url.toString();
}

/** The current Jest worker's ID (`1` when running in band). */
export function currentWorkerId(): string {
  const id = process.env.JEST_WORKER_ID;
  if (id === undefined || id === '') {
    throw new Error('JEST_WORKER_ID is not set; run through the Jest integration project');
  }
  return id;
}

export function workerDatabaseName(workerId: string = currentWorkerId()): string {
  return `${harnessPrefix()}w${workerId}`;
}

/** A Prisma client connected to the current Jest worker's own database. */
export function createWorkerClient(): PrismaClient {
  return createPrismaClient(withDatabase(workerDatabaseName()));
}

/**
 * Empties every table in the `public` schema except Prisma's migration
 * history, restarting identities. The integration project already calls it
 * before every test (./reset-between-tests.ts); call it directly only to empty
 * the database in the middle of a test.
 */
export async function resetDatabase(client: PrismaClient): Promise<void> {
  const tables = await client.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map((t) => `"public"."${t.tablename.replaceAll('"', '""')}"`).join(', ');
  await client.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}
