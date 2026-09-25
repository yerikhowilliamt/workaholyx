// B0.4 capabilities 1, 2, 4, 5, 6 and 9: interactive transactions.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { type Client, createClient } from './db.js';
import { backendPid, deferred, sqlState, waitUntilBlocked } from './support.js';

let db: Client;
let observer: Client;

async function resetRow(id: number, value = 0): Promise<void> {
  await db.lockRow.upsert({ where: { id }, create: { id, value }, update: { value } });
}

before(() => {
  db = createClient();
  observer = createClient();
});

after(async () => {
  await Promise.all([db.$disconnect(), observer.$disconnect()]);
});

void describe('capability 1: interactive transaction at READ COMMITTED', () => {
  void it('runs at the requested isolation level and sees rows committed meanwhile', async () => {
    await resetRow(101, 1);
    const firstRead = deferred();
    const committed = deferred();

    const tx = db.$transaction(
      async (t) => {
        const [level] = await t.$queryRaw<{ level: string }[]>`
          SELECT current_setting('transaction_isolation') AS level`;
        const before = await t.lockRow.findUniqueOrThrow({ where: { id: 101 } });
        firstRead.resolve();
        await committed.promise;
        const afterCommit = await t.lockRow.findUniqueOrThrow({ where: { id: 101 } });
        return { level: level?.level, before: before.value, after: afterCommit.value };
      },
      { isolationLevel: 'ReadCommitted' },
    );

    await firstRead.promise;
    await observer.lockRow.update({ where: { id: 101 }, data: { value: 2 } });
    committed.resolve();

    // READ COMMITTED takes a new snapshot per statement: the second read sees 2.
    assert.deepEqual(await tx, { level: 'read committed', before: 1, after: 2 });
  });

  void it('honours a non-default level, so the option really reaches PostgreSQL', async () => {
    const level = await db.$transaction(
      (t) =>
        t.$queryRaw<{ level: string }[]>`SELECT current_setting('transaction_isolation') AS level`,
      { isolationLevel: 'Serializable' },
    );
    assert.equal(level[0]?.level, 'serializable');
  });
});

void describe('capability 2: FOR UPDATE / FOR SHARE through $queryRaw block a second transaction', () => {
  void it('FOR UPDATE: B waits on A (proven by pg_stat_activity) and then reads A’s committed value', async () => {
    await resetRow(201, 0);
    const aLocked = deferred<number>();
    const releaseA = deferred();
    const bPid = deferred<number>();

    const txA = db.$transaction(
      async (t) => {
        const pid = await backendPid(t);
        await t.$queryRaw`SELECT id FROM spike_lock_rows WHERE id = ${201} FOR UPDATE`;
        aLocked.resolve(pid);
        await releaseA.promise;
        await t.$executeRaw`UPDATE spike_lock_rows SET value = value + 1 WHERE id = ${201}`;
      },
      { isolationLevel: 'ReadCommitted', timeout: 10_000 },
    );
    const aPid = await aLocked.promise;

    const txB = db.$transaction(
      async (t) => {
        bPid.resolve(await backendPid(t));
        const rows = await t.$queryRaw<{ value: number }[]>`
          SELECT value FROM spike_lock_rows WHERE id = ${201} FOR UPDATE`;
        await t.$executeRaw`UPDATE spike_lock_rows SET value = value + 10 WHERE id = ${201}`;
        return rows[0]?.value;
      },
      { isolationLevel: 'ReadCommitted', timeout: 10_000 },
    );

    const wait = await waitUntilBlocked(observer, await bPid.promise, aPid);
    assert.equal(wait.waitEventType, 'Lock');
    const [lock] = await observer.$queryRaw<{ granted: boolean; mode: string }[]>`
      SELECT granted, mode FROM pg_locks
      WHERE pid = ${await bPid.promise} AND locktype = 'transactionid' AND NOT granted`;
    assert.deepEqual(lock, { granted: false, mode: 'ShareLock' });

    releaseA.resolve();
    await txA;
    assert.equal(await txB, 1, 'B re-read the row after A committed');
    const final = await observer.lockRow.findUniqueOrThrow({ where: { id: 201 } });
    assert.equal(final.value, 11);
  });

  void it('FOR SHARE: a second FOR SHARE is granted, FOR UPDATE waits until the sharer commits', async () => {
    await resetRow(202, 0);
    const aLocked = deferred<number>();
    const releaseA = deferred();
    const cPid = deferred<number>();

    const txA = db.$transaction(
      async (t) => {
        const pid = await backendPid(t);
        await t.$queryRaw`SELECT id FROM spike_lock_rows WHERE id = ${202} FOR SHARE`;
        aLocked.resolve(pid);
        await releaseA.promise;
      },
      { isolationLevel: 'ReadCommitted', timeout: 10_000 },
    );
    const aPid = await aLocked.promise;

    // B takes FOR SHARE on the same row and commits while A still holds it.
    await db.$transaction(
      (t) => t.$queryRaw`SELECT id FROM spike_lock_rows WHERE id = ${202} FOR SHARE`,
      { isolationLevel: 'ReadCommitted', timeout: 10_000 },
    );

    const txC = db.$transaction(
      async (t) => {
        cPid.resolve(await backendPid(t));
        await t.$queryRaw`SELECT id FROM spike_lock_rows WHERE id = ${202} FOR UPDATE`;
        await t.$executeRaw`UPDATE spike_lock_rows SET value = 5 WHERE id = ${202}`;
      },
      { isolationLevel: 'ReadCommitted', timeout: 10_000 },
    );

    await waitUntilBlocked(observer, await cPid.promise, aPid);
    releaseA.resolve();
    await txA;
    await txC;
    assert.equal((await observer.lockRow.findUniqueOrThrow({ where: { id: 202 } })).value, 5);
  });
});

void describe('capability 4: pg_xact_commit_timestamp(xmin)', () => {
  void it('is NULL inside the writing transaction and set after COMMIT', async () => {
    await db.lockRow.deleteMany({ where: { id: 401 } });
    const insideTx = await db.$transaction(async (t) => {
      await t.lockRow.create({ data: { id: 401, value: 0 } });
      return t.$queryRaw<{ ts: Date | null }[]>`
        SELECT pg_xact_commit_timestamp(xmin) AS ts FROM spike_lock_rows WHERE id = ${401}`;
    });
    assert.equal(insideTx[0]?.ts, null);

    const [row] = await db.$queryRaw<{ ts: Date | null; now: Date }[]>`
      SELECT pg_xact_commit_timestamp(xmin) AS ts, clock_timestamp() AS now
      FROM spike_lock_rows WHERE id = ${401}`;
    assert.ok(row?.ts instanceof Date, 'commit timestamp is a Date');
    assert.ok(row.ts.getTime() <= row.now.getTime());
    assert.ok(row.now.getTime() - row.ts.getTime() < 60_000);
  });
});

void describe('capability 5: clock_timestamp() inside a transaction', () => {
  void it('advances between statements while now() stays at the transaction start', async () => {
    const samples = await db.$transaction(async (t) => {
      const read = () =>
        t.$queryRaw<{ now_us: bigint; clock_us: bigint }[]>`
          SELECT (extract(epoch FROM now()) * 1000000)::bigint AS now_us,
                 (extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS clock_us`;
      const first = (await read())[0];
      await t.$executeRaw`SELECT pg_sleep(0.005)`;
      const second = (await read())[0];
      return { first, second };
    });
    assert.ok(samples.first && samples.second);
    assert.equal(samples.first.now_us, samples.second.now_us, 'now() is frozen');
    assert.ok(samples.second.clock_us > samples.first.clock_us, 'clock_timestamp() advances');
    assert.ok(samples.first.clock_us >= samples.first.now_us);
  });
});

void describe('capability 6: interactive transaction timeout is configurable', () => {
  void it('a per-transaction timeout aborts and rolls back the work', async () => {
    await db.lockRow.deleteMany({ where: { id: 601 } });
    const started = Date.now();
    await assert.rejects(
      db.$transaction(
        async (t) => {
          await t.lockRow.create({ data: { id: 601, value: 0 } });
          await t.$executeRaw`SELECT pg_sleep(1)`;
          await t.lockRow.update({ where: { id: 601 }, data: { value: 1 } });
        },
        { timeout: 200, maxWait: 1_000 },
      ),
      (error: unknown) => {
        const e = error as { code?: string; message?: string };
        assert.equal(e.code, 'P2028', String(e.message));
        return true;
      },
    );
    assert.ok(Date.now() - started < 5_000, 'the default 5 s timeout was not used');
    assert.equal(await observer.lockRow.findUnique({ where: { id: 601 } }), null, 'rolled back');
  });

  void it('a client-wide default applies to every transaction', async () => {
    const strict = createClient(undefined, { timeout: 150, maxWait: 1_000 });
    try {
      await assert.rejects(
        strict.$transaction(async (t) => {
          await t.$executeRaw`SELECT pg_sleep(0.6)`;
          await t.$queryRaw`SELECT 1`;
        }),
        (error: unknown) => (error as { code?: string }).code === 'P2028',
      );
      // Within the limit it commits normally.
      await strict.$transaction((t) => t.$queryRaw`SELECT 1`);
    } finally {
      await strict.$disconnect();
    }
  });
});

void describe('capability 9: REPEATABLE READ, READ ONLY transaction', () => {
  void it('keeps one snapshot for all reads and rejects writes', async () => {
    await resetRow(901, 1);
    const firstRead = deferred();
    const committed = deferred();

    const tx = db
      .$transaction(
        async (t) => {
          await t.$executeRaw`SET TRANSACTION READ ONLY`;
          const [settings] = await t.$queryRaw<{ level: string; ro: string }[]>`
          SELECT current_setting('transaction_isolation') AS level,
                 current_setting('transaction_read_only') AS ro`;
          const before = await t.lockRow.findUniqueOrThrow({ where: { id: 901 } });
          firstRead.resolve();
          await committed.promise;
          const afterCommit = await t.lockRow.findUniqueOrThrow({ where: { id: 901 } });
          let writeState: string | undefined;
          try {
            await t.$executeRaw`UPDATE spike_lock_rows SET value = 99 WHERE id = ${901}`;
          } catch (error) {
            writeState = sqlState(error);
          }
          return { settings, before: before.value, after: afterCommit.value, writeState };
        },
        { isolationLevel: 'RepeatableRead' },
      )
      .catch((error: unknown) => ({ rejected: sqlState(error) ?? String(error) }));

    await firstRead.promise;
    await observer.lockRow.update({ where: { id: 901 }, data: { value: 2 } });
    committed.resolve();

    const result = await tx;
    assert.ok(!('rejected' in result), JSON.stringify(result));
    assert.deepEqual(result.settings, { level: 'repeatable read', ro: 'on' });
    assert.equal(result.before, 1);
    assert.equal(result.after, 1, 'the concurrent commit is invisible to the snapshot');
    assert.equal(result.writeState, '25006', 'read_only_sql_transaction');
    assert.equal((await observer.lockRow.findUniqueOrThrow({ where: { id: 901 } })).value, 2);
  });
});
