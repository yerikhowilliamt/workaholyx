// The reset helper empties the worker's database between test files and on request. With
// --runInBand this file and isolation.int-spec.ts share worker 1's database, and each leaves
// rows behind, so the second file to run proves that connecting resets it.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { connectTestDatabase, type TestDatabase } from './database';

const WORKER_ID = process.env.JEST_WORKER_ID ?? '';
// Spelled out here rather than taken from database.ts, so a naming bug there cannot hide.
const EXPECTED_NAME = `${process.env.WORKAHOLYX_TEST_DATABASE_PREFIX ?? ''}_w${WORKER_ID}`;

let db: TestDatabase;

beforeAll(async () => {
  db = await connectTestDatabase();
});

afterAll(async () => {
  await db.disconnect();
});

async function migrationCount(): Promise<number> {
  const rows = await db.prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM _prisma_migrations`;
  return rows[0]?.count ?? -1;
}

describe('integration test database reset', () => {
  it(`worker ${WORKER_ID} starts from an empty database ${EXPECTED_NAME}`, async () => {
    const rows = await db.prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
    expect(rows).toEqual([{ name: EXPECTED_NAME }]);
    expect(await db.prisma.harnessCounter.count()).toBe(0);
  });

  it('empties every table and keeps the migration history', async () => {
    const migrationsBefore = await migrationCount();
    expect(migrationsBefore).toBeGreaterThan(0);
    await db.prisma.harnessCounter.createMany({
      data: ['a', 'b', 'c'].map((name) => ({ id: uuidv7(), name })),
    });
    expect(await db.prisma.harnessCounter.count()).toBe(3);

    await db.reset();

    expect(await db.prisma.harnessCounter.count()).toBe(0);
    expect(await migrationCount()).toBe(migrationsBefore);
  });

  it('leaves a row behind for the next test file on this worker', async () => {
    await db.prisma.harnessCounter.create({ data: { id: uuidv7(), name: 'left-behind' } });
    expect(await db.prisma.harnessCounter.count()).toBe(1);
  });
});
