// Each Jest worker runs on its own database, cloned from the migrated template. Run with several
// workers to see one database per worker in the test titles:
//   pnpm --filter @workaholyx/api test -- --selectProjects integration --maxWorkers=2 --verbose
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { connectTestDatabase, type TestDatabase } from './database';

const WORKER_ID = process.env.JEST_WORKER_ID ?? '';
// Spelled out here rather than taken from database.ts, so a naming bug there cannot hide.
const EXPECTED_NAME = `${process.env.WORKAHOLYX_TEST_DATABASE_PREFIX ?? ''}_w${WORKER_ID}`;

const MIGRATIONS = readdirSync(path.resolve(__dirname, '../../prisma/migrations'), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

async function counterNames(db: TestDatabase): Promise<string[]> {
  const rows = await db.prisma.harnessCounter.findMany({ select: { name: true } });
  return rows.map((row) => row.name);
}

let db: TestDatabase;

beforeAll(async () => {
  db = await connectTestDatabase();
});

afterAll(async () => {
  await db.disconnect();
});

describe('integration test database per worker', () => {
  it(`worker ${WORKER_ID} runs on its own database ${EXPECTED_NAME}`, async () => {
    const rows = await db.prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
    expect(rows).toEqual([{ name: EXPECTED_NAME }]);
    expect(db.name).toBe(EXPECTED_NAME);
    expect(EXPECTED_NAME).toMatch(/^workaholyx_test_[0-9a-f]{8}_w\d+$/);
  });

  it('starts empty, even after an earlier test file in this worker left rows behind', async () => {
    expect(await db.prisma.harnessCounter.count()).toBe(0);
  });

  it('holds every migration, cloned from the template', async () => {
    const rows = await db.prisma.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM _prisma_migrations
       WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
       ORDER BY migration_name`;
    expect(rows.map((row) => row.migration_name)).toEqual(MIGRATIONS);
    expect(MIGRATIONS.length).toBeGreaterThan(0);
  });

  it('does not see rows inserted in another worker database, and the other does not see its rows', async () => {
    // A second database cloned the same way a worker's is, under a key no real worker uses.
    const other = await connectTestDatabase(`w${WORKER_ID}_probe`);
    try {
      expect(other.name).not.toBe(db.name);
      const ownName = `own-${uuidv7()}`;
      const otherName = `other-${uuidv7()}`;
      await db.prisma.harnessCounter.create({ data: { id: uuidv7(), name: ownName } });
      await other.prisma.harnessCounter.create({ data: { id: uuidv7(), name: otherName } });

      const seenHere = await counterNames(db);
      const seenThere = await counterNames(other);
      expect(seenHere).toContain(ownName);
      expect(seenHere).not.toContain(otherName);
      expect(seenThere).toContain(otherName);
      expect(seenThere).not.toContain(ownName);
    } finally {
      await other.disconnect();
    }
    // The row inserted here stays: a later file on this worker must still start empty.
  });
});
