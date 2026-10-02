// Commit timestamps on real PostgreSQL (B0 testing strategy, phase plan §7):
// `track_commit_timestamp = on` (Compose and CI) makes pg_xact_commit_timestamp
// return when the transaction that wrote a row committed. Later phases rely on
// it (the window anchor, System Design §4.8.1 and V-16), so the suite keeps
// proving it, not only the setting. The B0.4 spike proved it first; this test
// replaces that evidence after the spike was deleted.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { createWorkerClient } from '../testing/integration/database.js';
import type { PrismaClient } from './prisma-client.js';
import { uuidv7 } from './uuidv7.js';

let db: PrismaClient;

beforeAll(() => {
  db = createWorkerClient();
});

afterAll(async () => {
  await db.$disconnect();
});

type Queryable = Pick<PrismaClient, '$queryRaw'>;

async function committedAt(client: Queryable, id: string): Promise<Date | null> {
  const rows = await client.$queryRaw<{ committed_at: Date | null }[]>`
    SELECT pg_xact_commit_timestamp(xmin) AS committed_at
    FROM harness_counters WHERE id = ${id}::uuid`;
  const row = rows[0];
  if (row === undefined) throw new Error('row not found');
  return row.committed_at;
}

/** The commit time in milliseconds; fails when the row has none. */
async function commitTime(client: Queryable, id: string): Promise<number> {
  const value = await committedAt(client, id);
  if (value === null) throw new Error('the row has no commit timestamp');
  return value.getTime();
}

async function databaseNow(client: Queryable): Promise<Date> {
  const rows = await client.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const row = rows[0];
  if (row === undefined) throw new Error('clock_timestamp() returned no row');
  return row.now;
}

describe('pg_xact_commit_timestamp', () => {
  it('is NULL inside the writing transaction and the commit time after COMMIT', async () => {
    const id = uuidv7();
    const before = await databaseNow(db);

    const inside = await db.$transaction(async (tx) => {
      await tx.harnessCounter.create({ data: { id, name: 'commit-ts:insert' } });
      return committedAt(tx, id);
    });
    expect(inside).toBeNull();

    const after = await commitTime(db, id);
    const now = await databaseNow(db);
    expect(after).toBeGreaterThanOrEqual(before.getTime());
    expect(after).toBeLessThanOrEqual(now.getTime());
  });

  it('moves to the commit time of the transaction that last updated the row', async () => {
    const id = uuidv7();
    await db.harnessCounter.create({ data: { id, name: 'commit-ts:update' } });
    const inserted = await commitTime(db, id);

    await db.harnessCounter.update({ where: { id }, data: { value: 1 } });
    const updated = await commitTime(db, id);

    expect(updated).toBeGreaterThan(inserted);
  });
});
