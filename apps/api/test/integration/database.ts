// Integration test databases, step 2: each Jest worker clones its own database from the
// migrated template, and every test file starts from an empty database.
//
//   let db: TestDatabase;
//   beforeAll(async () => { db = await connectTestDatabase(); });
//   afterAll(() => db.disconnect());
//
// Test files in one worker run one after another on the same database; connecting resets it,
// so no file sees rows left by an earlier one. Call db.reset() for a clean state between tests.
import { PrismaPg } from '@prisma/adapter-pg';
import { DatabaseError } from 'pg';
import { PrismaClient } from '../../src/generated/prisma/client';
import { databaseUrl, quoteName, runPrefix, templateName, withAdmin } from './global-setup';

const DUPLICATE_DATABASE = '42P04';

export interface TestDatabase {
  readonly name: string;
  readonly url: string;
  readonly prisma: PrismaClient;
  /** Empties every table except Prisma's migration history. */
  reset(): Promise<void>;
  disconnect(): Promise<void>;
}

/** The current worker's key: `w<JEST_WORKER_ID>`. */
export function workerKey(): string {
  const id = process.env.JEST_WORKER_ID;
  if (!id) throw new Error('JEST_WORKER_ID is not set: run integration tests through Jest.');
  return `w${id}`;
}

/** The database a key maps to in this run; quoteName rejects keys outside [a-z0-9_]. */
export function testDatabaseName(key: string = workerKey()): string {
  const name = `${runPrefix()}_${key}`;
  quoteName(name);
  return name;
}

/** Clones the template into `name`; false if an earlier test file already cloned it. */
async function createFromTemplate(name: string): Promise<boolean> {
  return withAdmin(async (admin) => {
    try {
      await admin.query(
        `CREATE DATABASE ${quoteName(name)} TEMPLATE ${quoteName(templateName(runPrefix()))}`,
      );
      return true;
    } catch (error: unknown) {
      // An earlier test file in this worker already cloned it.
      if (!(error instanceof DatabaseError && error.code === DUPLICATE_DATABASE)) throw error;
      return false;
    }
  });
}

function quoteTable(name: string): string {
  return `"public"."${name.replaceAll('"', '""')}"`;
}

async function resetDatabase(prisma: PrismaClient): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
     WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
     ORDER BY tablename`;
  if (tables.length === 0) return;
  const list = tables.map((table) => quoteTable(table.tablename)).join(', ');
  // Table names come from the catalog and are quoted above; nothing here is user input.
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

/**
 * Connects to the database for `key` (the current worker by default), cloning it from the
 * template on first use, and resets it. Other keys give a test a second, separate database.
 * A fresh clone is not reset: the template holds no rows (no migration inserts any), and the
 * TRUNCATE of every table is the slowest step of the setup.
 */
export async function connectTestDatabase(key: string = workerKey()): Promise<TestDatabase> {
  const name = testDatabaseName(key);
  const fresh = await createFromTemplate(name);
  const url = databaseUrl(name);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  if (!fresh) {
    try {
      await resetDatabase(prisma);
    } catch (error: unknown) {
      await prisma.$disconnect();
      throw error;
    }
  }
  return {
    name,
    url,
    prisma,
    reset: () => resetDatabase(prisma),
    disconnect: () => prisma.$disconnect(),
  };
}
