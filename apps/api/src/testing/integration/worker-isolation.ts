// Shared body of worker-isolation-a/b.int-spec.ts: proves that two test files
// running at the same time on different Jest workers each get their own
// database, and that rows one inserts never appear in the other's.
//
// The two files meet at a rendezvous held in PostgreSQL itself: each commits a
// `<self>:ready` row to its own database, then waits until the partner's
// `<partner>:ready` row is committed in some *other* worker database. Only then
// does it check its own database, so both rows exist at the same moment.
//
// A second `:done` step keeps each file from resetting its rows before the
// partner has seen them: a file commits `<self>:done` only after it has seen
// the partner's `:ready`. The file that passes this step first has its
// database reset right away, before its next test (./reset-between-tests.ts),
// so its `:done` row can vanish before the partner polls (ERR-008). The partner therefore also accepts, as proof that the step was
// passed, the partner's `:ready` row having disappeared: a file resets only
// after it has committed `:done`.
//
// Each wait is a bounded poll on committed state, not a sleep: if the files do
// not run in parallel (fewer than two workers), the rendezvous times out and the
// test fails with a message saying so.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { createPrismaClient, type PrismaClient } from '../../database/prisma-client.js';
import { uuidv7 } from '../../database/uuidv7.js';
import {
  createWorkerClient,
  harnessPrefix,
  resetDatabase,
  withDatabase,
  workerDatabaseName,
} from './database.js';

const RENDEZVOUS_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 50;
const TEST_TIMEOUT_MS = RENDEZVOUS_TIMEOUT_MS + 10_000;

export function describeWorkerIsolation(self: string, partner: string): void {
  describe(`integration database per Jest worker (${self})`, () => {
    let db: PrismaClient;
    const others = new Map<string, PrismaClient>();

    beforeAll(() => {
      db = createWorkerClient();
    });

    afterAll(async () => {
      await Promise.all([db, ...others.values()].map((client) => client.$disconnect()));
    });

    function clientFor(database: string): PrismaClient {
      let client = others.get(database);
      if (client === undefined) {
        client = createPrismaClient(withDatabase(database));
        others.set(database, client);
      }
      return client;
    }

    async function namesIn(database: string, names: string[]): Promise<string[]> {
      const rows = await clientFor(database).harnessCounter.findMany({
        where: { name: { in: names } },
      });
      return rows.map((row) => row.name);
    }

    /** Polls `check` until it returns a value, failing after the rendezvous timeout. */
    async function waitFor<T>(what: string, check: () => Promise<T | undefined>): Promise<T> {
      const deadline = Date.now() + RENDEZVOUS_TIMEOUT_MS;
      for (;;) {
        const result = await check();
        if (result !== undefined) return result;
        if (Date.now() > deadline) {
          throw new Error(
            `${what} within ${String(RENDEZVOUS_TIMEOUT_MS)} ms. This test needs at least ` +
              'two Jest workers running in parallel (see the test:integration script).',
          );
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    }

    /** Other worker databases in which the partner's `:ready` row is committed. */
    function waitForPartnerReady(): Promise<string[]> {
      const name = `${partner}:ready`;
      return waitFor(`"${name}" was not committed in another worker database`, async () => {
        const databases = await db.$queryRaw<{ datname: string }[]>`
          SELECT datname FROM pg_database
          WHERE starts_with(datname, ${`${harnessPrefix()}w`}) AND datname <> ${workerDatabaseName()}`;
        const found: string[] = [];
        for (const { datname } of databases) {
          if ((await namesIn(datname, [name])).length > 0) found.push(datname);
        }
        return found.length > 0 ? found : undefined;
      });
    }

    /** Waits until the partner, in `database`, has committed `:done` or has since reset. */
    function waitForPartnerDone(database: string): Promise<true> {
      const done = `${partner}:done`;
      const ready = `${partner}:ready`;
      return waitFor(`"${done}" was not committed in ${database}`, async () => {
        const names = await namesIn(database, [done, ready]);
        return names.includes(done) || !names.includes(ready) ? true : undefined;
      });
    }

    async function ownNames(): Promise<string[]> {
      const rows = await db.harnessCounter.findMany({ orderBy: { name: 'asc' } });
      return rows.map((row) => row.name);
    }

    it('connects to the worker’s own database, cloned from the migrated template', async () => {
      const [row] = await db.$queryRaw<{ database: string }[]>`
        SELECT current_database() AS database`;
      expect(row?.database).toBe(workerDatabaseName());
      const migrations = await db.$queryRaw<{ migration_name: string }[]>`
        SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
      expect(migrations.length).toBeGreaterThan(0);
    });

    it(
      'does not see the rows another worker inserts at the same time',
      async () => {
        await db.harnessCounter.create({ data: { id: uuidv7(), name: `${self}:ready` } });
        const partnerDatabases = await waitForPartnerReady();

        // The partner's row is committed in another database right now, and
        // this database holds only this file's row.
        expect(partnerDatabases).toHaveLength(1);
        expect(partnerDatabases).not.toContain(workerDatabaseName());
        expect(await ownNames()).toEqual([`${self}:ready`]);

        await db.harnessCounter.create({ data: { id: uuidv7(), name: `${self}:done` } });
        await waitForPartnerDone(partnerDatabases[0] ?? '');
        expect(await ownNames()).toEqual([`${self}:done`, `${self}:ready`]);
      },
      TEST_TIMEOUT_MS,
    );

    it('resetDatabase empties the harness tables and keeps the migration history', async () => {
      await db.harnessCounter.create({ data: { id: uuidv7(), name: `${self}:reset` } });
      await resetDatabase(db);
      expect(await db.harnessCounter.count()).toBe(0);
      const migrations = await db.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) AS count FROM _prisma_migrations`;
      expect(migrations[0]?.count).toBeGreaterThan(0n);
    });
  });
}
