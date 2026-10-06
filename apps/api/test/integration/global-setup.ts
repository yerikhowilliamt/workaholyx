// Integration test databases, step 1: create a template database and migrate it once per run.
// Each Jest worker then clones its own database from the template (database.ts), and global
// teardown drops every database of the run (global-teardown.ts).
//
// Global setup and teardown run in Jest's parent process, outside the module registry, so
// moduleNameMapper does not apply and the generated Prisma client cannot be loaded here. They
// use the pg driver directly; tests use Prisma.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';

const API_DIR = path.resolve(__dirname, '../..');
const ROOT_ENV_FILE = path.resolve(API_DIR, '../../.env');
const PRISMA_BIN = path.join(API_DIR, 'node_modules/.bin/prisma');

/** Carries this run's database name prefix to the test workers, which inherit the environment. */
export const PREFIX_ENV = 'WORKAHOLYX_TEST_DATABASE_PREFIX';

// Every name the harness creates or drops matches this, so it is safe to interpolate into
// CREATE/DROP DATABASE, and a bug can never touch a database outside the harness.
const NAME_PATTERN = /^workaholyx_test_[0-9a-f]{8}_[a-z0-9_]+$/;
const MAX_IDENTIFIER_LENGTH = 63;

/** The quoted identifier of a harness database; throws for any other name. */
export function quoteName(name: string): string {
  if (!NAME_PATTERN.test(name) || name.length > MAX_IDENTIFIER_LENGTH) {
    throw new Error(`Not a test harness database name: ${name}`);
  }
  return `"${name}"`;
}

function adminUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_URL must point at the Compose PostgreSQL (copy .env.example to .env).',
    );
  }
  return url;
}

/** DATABASE_URL with its database replaced; the URL itself is never logged. */
export function databaseUrl(name: string): string {
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

/** This run's prefix, set by global setup. */
export function runPrefix(): string {
  const prefix = process.env[PREFIX_ENV];
  if (!prefix) {
    throw new Error(
      `${PREFIX_ENV} is not set: run integration tests through the Jest integration project.`,
    );
  }
  return prefix;
}

export function templateName(prefix: string): string {
  return `${prefix}_template`;
}

/** Runs `work` on a connection to the database in DATABASE_URL, used only for CREATE/DROP DATABASE. */
export async function withAdmin<T>(work: (admin: Client) => Promise<T>): Promise<T> {
  const admin = new Client({ connectionString: adminUrl() });
  try {
    await admin.connect();
  } catch (error: unknown) {
    // pg names host and port (or the user), never the password or the URL.
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Integration tests need the Compose PostgreSQL (docker compose up -d): ${reason}`,
      {
        cause: error,
      },
    );
  }
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

/** Every database of the run with this prefix, template included. */
export async function runDatabases(admin: Client, prefix: string): Promise<string[]> {
  const result = await admin.query<{ datname: string }>(
    'SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY datname',
    [`${prefix}_`],
  );
  return result.rows.map((row) => row.datname);
}

function migrate(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      PRISMA_BIN,
      ['migrate', 'deploy'],
      { cwd: API_DIR, env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' } },
      (error, _stdout, stderr) => {
        if (error === null) {
          resolve();
        } else {
          reject(
            new Error(`prisma migrate deploy failed on the template database:\n${stderr.trim()}`),
          );
        }
      },
    );
  });
}

export default async function globalSetup(): Promise<void> {
  // Like `start` and prisma.config.ts: variables already set in the environment win.
  if (existsSync(ROOT_ENV_FILE)) {
    process.loadEnvFile(ROOT_ENV_FILE);
  }

  // Random per run, so two runs at the same time never drop each other's databases.
  const prefix = `workaholyx_test_${randomBytes(4).toString('hex')}`;
  const template = templateName(prefix);

  await withAdmin(async (admin) => {
    await admin.query(`CREATE DATABASE ${quoteName(template)}`);
    try {
      await migrate(databaseUrl(template));
      // CREATE DATABASE ... TEMPLATE fails while any session is connected to the template, so
      // after migrating nothing may connect to it again.
      await admin.query(`ALTER DATABASE ${quoteName(template)} WITH ALLOW_CONNECTIONS false`);
    } catch (error: unknown) {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteName(template)} WITH (FORCE)`);
      throw error;
    }
  });

  process.env[PREFIX_ENV] = prefix;
}
