// Integration test (real PostgreSQL; start Compose first): the migrations,
// including their raw SQL, apply to a clean database through the controlled
// command, and are reversed by re-creating the database. Run it with
// `pnpm --filter @workaholyx/api test:integration`.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { harnessPrefix } from '../testing/integration/database.js';
import { createPrismaClient, type PrismaClient } from './prisma-client.js';
import { uuidv7, uuidv7Timestamp } from './uuidv7.js';

const API_DIR = fileURLToPath(new URL('../../', import.meta.url));
const ROOT_ENV = fileURLToPath(new URL('../../../../.env', import.meta.url));
const TIMEOUT_MS = 60_000;

function baseDatabaseUrl(): URL {
  if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') {
    throw new Error('DATABASE_URL is required for integration tests (see .env.example)');
  }
  return new URL(url);
}

const base = baseDatabaseUrl();
// This test's own databases, named with the run's prefix so that runs at the
// same time do not collide; no other database is created or dropped.
const TEST_DB = `${harnessPrefix()}migrate`;
const SHADOW_DB = `${TEST_DB}_shadow`;
const testUrl = new URL(base);
testUrl.pathname = `/${TEST_DB}`;
const maintenanceUrl = new URL(base);
maintenanceUrl.pathname = '/postgres';

let admin: PrismaClient;

async function recreate(database: string): Promise<void> {
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
}

/** Runs an `apps/api` package script with DATABASE_URL set to the test database. */
function runScript(script: string): { status: number | null; output: string } {
  const result = spawnSync('pnpm', ['run', '--silent', script], {
    cwd: API_DIR,
    env: { ...process.env, DATABASE_URL: testUrl.toString(), NO_COLOR: '1' },
    encoding: 'utf8',
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** SQLSTATE of a failed statement (the error shape is described in ERR-005). */
function sqlState(error: unknown): string | undefined {
  const meta = (error as { meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } })
    .meta;
  return meta?.driverAdapterError?.cause?.originalCode;
}

async function expectMigratedSchema(): Promise<void> {
  const db = createPrismaClient(testUrl.toString());
  try {
    const migrations = await db.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY migration_name`;
    // Every committed migration, in order. A phase adds its migrations here
    // (ERD §2, plannings README §7); their own objects are tested next to the
    // module that uses them (for example identity/identity-schema.int-spec.ts).
    expect(migrations.map((m) => m.migration_name)).toEqual([
      '20260925073705_harness_counters',
      '20261002154728_identity_schema',
      '20261002154936_jobs',
      '20261004121156_governance_schema',
    ]);

    // PostgreSQL 18 also stores NOT NULL as constraints (contype 'n'); those
    // are column attributes, not the objects checked here.
    const constraints = await db.$queryRaw<
      { conname: string; contype: string; definition: string }[]
    >`
      SELECT conname, contype::text AS contype, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'harness_counters'::regclass AND contype <> 'n'
      ORDER BY conname`;
    expect(constraints).toEqual([
      {
        conname: 'harness_counters_name_nonblank',
        contype: 'c',
        definition: "CHECK ((btrim(name) <> ''::text))",
      },
      { conname: 'harness_counters_pkey', contype: 'p', definition: 'PRIMARY KEY (id)' },
    ]);
    const indexes = await db.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE tablename = 'harness_counters' ORDER BY indexname`;
    expect(indexes.map((i) => i.indexname)).toEqual([
      'harness_counters_name_key',
      'harness_counters_pkey',
    ]);

    // The raw CHECK is enforced.
    const blank = await db.harnessCounter.create({ data: { id: uuidv7(), name: '   ' } }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(sqlState(blank)).toBe('23514');

    // The generated client maps the model and fields to snake_case.
    const id = uuidv7();
    await db.harnessCounter.create({ data: { id, name: 'a' } });
    const rows = await db.$queryRaw<{ id: string; name: string; value: number }[]>`
      SELECT id::text, name, value FROM harness_counters`;
    expect(rows).toEqual([{ id, name: 'a', value: 0 }]);
    const stored = await db.harnessCounter.findUniqueOrThrow({ where: { id } });
    expect(uuidv7Timestamp(stored.id).getTime()).toBeLessThanOrEqual(stored.createdAt.getTime());
  } finally {
    await db.$disconnect();
  }
}

describe('migrations', () => {
  beforeAll(async () => {
    admin = createPrismaClient(maintenanceUrl.toString());
    await recreate(TEST_DB);
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const database of [TEST_DB, SHADOW_DB]) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
    await admin.$disconnect();
  }, TIMEOUT_MS);

  it(
    '`migrate` applies every migration, raw SQL included, to a clean database',
    async () => {
      const run = runScript('migrate');
      expect(run.output).toMatch(/All migrations have been successfully applied/);
      expect(run.status).toBe(0);
      await expectMigratedSchema();
    },
    TIMEOUT_MS,
  );

  it(
    'is reversed by re-creating the database, and applies again',
    async () => {
      await recreate(TEST_DB);
      const empty = createPrismaClient(testUrl.toString());
      try {
        const tables = await empty.$queryRaw<{ count: bigint }[]>`
          SELECT count(*) AS count FROM pg_tables WHERE schemaname = 'public'`;
        expect(tables[0]?.count).toBe(0n);
      } finally {
        await empty.$disconnect();
      }

      const run = runScript('migrate');
      expect(run.status).toBe(0);
      await expectMigratedSchema();
    },
    TIMEOUT_MS,
  );

  it(
    '`migrate:diff` finds no drift between the migrations and schema.prisma',
    async () => {
      await recreate(SHADOW_DB);
      const run = runScript('migrate:diff');
      expect(run.output).not.toMatch(/Error/);
      expect(run.status).toBe(0);
    },
    TIMEOUT_MS,
  );
});
