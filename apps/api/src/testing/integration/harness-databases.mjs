// @ts-check
// Creates and drops the integration test databases for the Jest `integration`
// project (global setup and teardown). These modules run in Jest's main
// process, where Node loads their imports natively rather than through
// ts-jest, so they are plain JavaScript and use the compiled client in `dist/`
// (the test:integration script builds first).
//
// Every run gets its own prefix `<db>_it_<run>_`, where `<run>` is 8 random hex
// digits, so runs at the same time against one server never touch each other's
// databases:
//   <db>_it_<run>_template   migrated once per run, never used by tests
//   <db>_it_<run>_w<N>       the database of Jest worker N
//   <db>_it_<run>_migrate…   migrations.int-spec.ts's own databases
// A run is alive while its main process holds a session-level advisory lock on
// the prefix, taken on one pinned connection to the `postgres` database. Global
// setup drops the databases of runs whose lock is free (an aborted run's
// connection is closed, so its lock is released); global teardown drops the
// run's own databases. Only databases with the `<db>_it_` prefix are ever
// created or dropped. Tests find their database through ./database.ts.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

import { createPrismaClient } from '../../../dist/database/prisma-client.js';

const API_DIR = fileURLToPath(new URL('../../../', import.meta.url));
const ROOT_ENV = fileURLToPath(new URL('../../../../../.env', import.meta.url));

/** Environment variable through which test workers learn the run's prefix. */
export const PREFIX_VARIABLE = 'INTEGRATION_DATABASE_PREFIX';

/** Longest suffix the harness appends to a run prefix (`migrate_shadow`). */
const LONGEST_SUFFIX = 'migrate_shadow'.length;
/** PostgreSQL's identifier limit (NAMEDATALEN - 1). */
const MAX_IDENTIFIER = 63;

/**
 * Carries the pinned admin client from global setup to global teardown. Jest
 * shares globals between the two hooks, not module state.
 * @typedef {{ admin: import('../../../dist/database/prisma-client.js').PrismaClient, prefix: string }} HarnessRun
 */
const RUN_KEY = '__workaholyxIntegrationRun';

/** DATABASE_URL from the environment or the root .env (a variable already set wins). */
function baseUrl() {
  if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);
  const value = process.env.DATABASE_URL;
  if (value === undefined || value === '') {
    throw new Error('DATABASE_URL is required for integration tests (see .env.example)');
  }
  return new URL(value);
}

/** DATABASE_URL with its database replaced by `database`. */
function urlFor(/** @type {string} */ database) {
  const url = baseUrl();
  url.pathname = `/${database}`;
  return url.toString();
}

/** `<db>_it_`, the prefix every harness database starts with. */
function harnessPrefix() {
  return `${baseUrl().pathname.slice(1)}_it_`;
}

/** @typedef {import('../../../dist/database/prisma-client.js').PrismaClient} PrismaClient */

/** Whether this session could take `prefix`'s lock, i.e. no live run holds it. */
async function tryLock(/** @type {PrismaClient} */ admin, /** @type {string} */ prefix) {
  /** @type {{ locked: boolean }[]} */
  const [row] = await admin.$queryRaw`SELECT pg_try_advisory_lock(hashtext(${prefix})) AS locked`;
  return row?.locked === true;
}

async function unlock(/** @type {PrismaClient} */ admin, /** @type {string} */ prefix) {
  await admin.$queryRaw`SELECT pg_advisory_unlock(hashtext(${prefix}))`;
}

async function dropDatabases(/** @type {PrismaClient} */ admin, /** @type {string} */ prefix) {
  /** @type {{ datname: string }[]} */
  const databases = await admin.$queryRaw`
    SELECT datname FROM pg_database WHERE starts_with(datname, ${prefix})`;
  for (const { datname } of databases) {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  }
}

/**
 * Drops the databases of every run that is no longer alive. A database with
 * the harness prefix but no run ID (the pre-run-ID layout) is dropped too.
 */
async function dropAbandonedRuns(/** @type {PrismaClient} */ admin, /** @type {string} */ own) {
  const base = harnessPrefix();
  /** @type {{ datname: string }[]} */
  const databases = await admin.$queryRaw`
    SELECT datname FROM pg_database WHERE starts_with(datname, ${base})`;
  const runs = new Set();
  for (const { datname } of databases) {
    const run = /^([0-9a-f]{8})_/.exec(datname.slice(base.length))?.[1];
    if (run === undefined) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    } else {
      runs.add(`${base}${run}_`);
    }
  }
  runs.delete(own);
  for (const prefix of runs) {
    if (await tryLock(admin, prefix)) {
      await dropDatabases(admin, prefix);
      await unlock(admin, prefix);
    }
  }
}

/**
 * Starts a run: takes the run's lock, drops abandoned runs, creates and
 * migrates the template through the controlled migration command, and clones
 * one database per worker (IDs 1 to `workers`).
 */
export async function createHarnessDatabases(/** @type {number} */ workers) {
  const prefix = `${harnessPrefix()}${randomBytes(4).toString('hex')}_`;
  if (prefix.length + LONGEST_SUFFIX > MAX_IDENTIFIER) {
    throw new Error(
      `"${prefix}migrate_shadow" exceeds PostgreSQL's ${String(MAX_IDENTIFIER)}-character ` +
        'identifier limit; use a shorter database name in DATABASE_URL',
    );
  }
  // One connection that is never closed while idle, so the session-level
  // advisory lock lives exactly as long as this run's main process.
  const admin = createPrismaClient(urlFor('postgres'), { max: 1, idleTimeoutMillis: 0 });
  try {
    if (!(await tryLock(admin, prefix))) {
      throw new Error(`Could not lock the new integration run ${prefix}`);
    }
    await dropAbandonedRuns(admin, prefix);

    const template = `${prefix}template`;
    await admin.$executeRawUnsafe(`CREATE DATABASE "${template}"`);
    const migrate = spawnSync('pnpm', ['run', '--silent', 'migrate'], {
      cwd: API_DIR,
      env: { ...process.env, DATABASE_URL: urlFor(template), NO_COLOR: '1' },
      encoding: 'utf8',
    });
    if (migrate.status !== 0) {
      throw new Error(
        `Migrating the integration template database failed:\n${migrate.stdout}${migrate.stderr}`,
      );
    }
    // Cloning needs the template to have no open connection; migrate has exited.
    for (let worker = 1; worker <= workers; worker++) {
      await admin.$executeRawUnsafe(
        `CREATE DATABASE "${prefix}w${String(worker)}" TEMPLATE "${template}"`,
      );
    }
  } catch (error) {
    // Closing the connection releases the lock, so the next run drops what
    // this one created.
    await admin.$disconnect();
    throw error;
  }
  /** @type {Record<string, HarnessRun | undefined>} */ (globalThis)[RUN_KEY] = { admin, prefix };
  // Jest workers are spawned after global setup and inherit this variable.
  process.env[PREFIX_VARIABLE] = prefix;
}

/** Ends the run started by createHarnessDatabases: drops its databases and releases its lock. */
export async function dropHarnessDatabases() {
  const run = /** @type {Record<string, HarnessRun | undefined>} */ (globalThis)[RUN_KEY];
  if (run === undefined) return;
  try {
    await dropDatabases(run.admin, run.prefix);
    await unlock(run.admin, run.prefix);
  } finally {
    await run.admin.$disconnect();
  }
}
