// B0.9 persistence spike: proves the ten Prisma capabilities of the micro-task against real
// PostgreSQL. It creates a scratch database and a shadow database, and drops both afterwards.
// Run with `pnpm --filter @workaholyx/api spike:prisma` (Compose stack up, DATABASE_URL set).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../../node_modules/.prisma-spike/client/client';

jest.setTimeout(60_000);

const SPIKE_DIR = __dirname;
const API_DIR = path.resolve(SPIKE_DIR, '../..');
const PRISMA_BIN = path.join(API_DIR, 'node_modules/.bin/prisma');
const CONFIG_FILE = path.join(SPIKE_DIR, 'prisma.config.ts');
const SCHEMA_FILE = path.join(SPIKE_DIR, 'schema.prisma');
const MIGRATIONS_DIR = path.join(SPIKE_DIR, 'migrations');
const FIRST_MIGRATION = '0001_raw_objects';

const ADMIN_URL = process.env.DATABASE_URL;
if (!ADMIN_URL) {
  throw new Error('DATABASE_URL must point at the Compose PostgreSQL (copy .env.example).');
}

// Generated hex only, so the name is safe to interpolate into CREATE/DROP DATABASE.
const DB_NAME = `workaholyx_spike_${randomBytes(4).toString('hex')}`;
const SHADOW_DB_NAME = `${DB_NAME}_shadow`;

function databaseUrl(name: string): string {
  const url = new URL(ADMIN_URL ?? '');
  url.pathname = `/${name}`;
  return url.toString();
}

const SPIKE_URL = databaseUrl(DB_NAME);
const SHADOW_URL = databaseUrl(SHADOW_DB_NAME);

/** Optional evidence trail for the handoff (JSON lines); off unless SPIKE_EVIDENCE_FILE is set. */
function evidence(label: string, data: unknown): void {
  const file = process.env.SPIKE_EVIDENCE_FILE;
  if (file) appendFileSync(file, `${JSON.stringify({ label, data })}\n`);
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runPrisma(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      PRISMA_BIN,
      [...args, '--config', CONFIG_FILE],
      {
        cwd: API_DIR,
        env: {
          ...process.env,
          SPIKE_DATABASE_URL: SPIKE_URL,
          SPIKE_SHADOW_DATABASE_URL: SHADOW_URL,
          PRISMA_HIDE_UPDATE_MESSAGE: '1',
          ...extraEnv,
        },
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

function first<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('expected at least one row');
  return row;
}

/** The PostgreSQL SQLSTATE behind a Prisma error, wherever the driver adapter put it. */
function sqlState(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const visit = (value: unknown): string | undefined => {
    if (typeof value !== 'object' || value === null || seen.has(value)) return undefined;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (typeof record.originalCode === 'string') return record.originalCode;
    for (const key of ['cause', 'meta', 'driverAdapterError']) {
      const found = visit(record[key]);
      if (found) return found;
    }
    return undefined;
  };
  return visit(error);
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

/** A checkpoint the test releases explicitly (the real barrier helper arrives in B0.15). */
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface RawObject {
  name: string;
  definition: string;
}

let admin: PrismaClient;
let db: PrismaClient;
const deployResults: Record<string, CliResult> = {};
let rawObjectsAfterFirstMigration: RawObject[] = [];
let tempMigrationsDir = '';

/** Every hand-written object of migration 0001, with its definition as PostgreSQL reports it. */
function rawObjects(client: PrismaClient): Promise<RawObject[]> {
  return client.$queryRaw<RawObject[]>`
    SELECT name, definition FROM (
      SELECT 'constraint ' || conname AS name,
             pg_get_constraintdef(oid) || ' deferrable=' || condeferrable || ' deferred=' || condeferred
               || ' on_delete=' || confdeltype::text AS definition
        FROM pg_constraint
       WHERE conname IN ('spike_workspaces_name_check', 'spike_cards_board_status_position_key',
                         'spike_cards_outcome_check', 'spike_card_changes_card_id_fkey',
                         'spike_cards_outcome_change_id_fkey')
      UNION ALL
      SELECT 'index ' || indexname, indexdef
        FROM pg_indexes
       WHERE indexname IN ('spike_memberships_current_key', 'spike_invitations_pending_key',
                           'spike_invitations_meta_source_idx')
      UNION ALL
      SELECT 'trigger ' || tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
      UNION ALL
      SELECT 'function ' || proname, md5(prosrc) FROM pg_proc
       WHERE proname = 'spike_workspaces_freeze_review_required'
      UNION ALL
      SELECT 'extension ' || extname, extversion FROM pg_extension WHERE extname = 'citext'
      UNION ALL
      SELECT 'column ' || table_name || '.' || column_name, udt_name
        FROM information_schema.columns
       WHERE table_name = 'spike_invitations' AND column_name = 'email'
    ) objects
    ORDER BY name`;
}

beforeAll(async () => {
  admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: ADMIN_URL }) });
  await admin.$executeRawUnsafe(`CREATE DATABASE "${DB_NAME}"`);
  await admin.$executeRawUnsafe(`CREATE DATABASE "${SHADOW_DB_NAME}"`);

  // Deploy 0001 on its own first, so capability 7 can compare the raw objects before and after 0002.
  tempMigrationsDir = mkdtempSync(path.join(tmpdir(), 'workaholyx-spike-'));
  cpSync(
    path.join(MIGRATIONS_DIR, FIRST_MIGRATION),
    path.join(tempMigrationsDir, FIRST_MIGRATION),
    {
      recursive: true,
    },
  );
  cpSync(
    path.join(MIGRATIONS_DIR, 'migration_lock.toml'),
    path.join(tempMigrationsDir, 'migration_lock.toml'),
  );
  deployResults.first = await runPrisma(['migrate', 'deploy'], {
    SPIKE_MIGRATIONS_PATH: tempMigrationsDir,
  });

  db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: SPIKE_URL }),
    // Capability 6: the client-wide default for interactive transactions.
    transactionOptions: { maxWait: 2_000, timeout: 5_000 },
  });
  rawObjectsAfterFirstMigration = await rawObjects(db);

  deployResults.all = await runPrisma(['migrate', 'deploy']);
});

afterAll(async () => {
  // Undefined when setup failed early; the scratch databases are dropped regardless.
  await (db as PrismaClient | undefined)?.$disconnect();
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${SHADOW_DB_NAME}" WITH (FORCE)`);
  const leftover = await admin.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM pg_database WHERE datname IN (${DB_NAME}, ${SHADOW_DB_NAME})`;
  evidence('teardown: scratch databases left', first(leftover).count);
  await admin.$disconnect();
  rmSync(tempMigrationsDir, { recursive: true, force: true });
});

describe('migrations apply', () => {
  it('deploys 0001 alone, then the generated second migration', () => {
    evidence('migrate deploy (0001 only)', deployResults.first);
    evidence('migrate deploy (all)', deployResults.all);
    expect(deployResults.first?.code).toBe(0);
    expect(deployResults.all?.code).toBe(0);
    expect(deployResults.all?.stdout).toContain('All migrations have been successfully applied');
  });
});

describe('capability 1: interactive transaction at READ COMMITTED', () => {
  it('runs at READ COMMITTED and sees rows committed by others between statements', async () => {
    await db.spikeCounter.create({ data: { id: 10, value: 0 } });

    const observed = await db.$transaction(
      async (tx) => {
        const { level } = first(
          await tx.$queryRaw<{ level: string }[]>`
            SELECT current_setting('transaction_isolation') AS level`,
        );
        const before = first(await tx.spikeCounter.findMany({ where: { id: 10 } })).value;
        // A separate connection commits while this transaction is open.
        await db.spikeCounter.update({ where: { id: 10 }, data: { value: 7 } });
        const after = first(await tx.spikeCounter.findMany({ where: { id: 10 } })).value;
        return { level, before, after };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    evidence('capability 1', observed);
    expect(observed).toEqual({ level: 'read committed', before: 0, after: 7 });
  });
});

interface LockWait {
  waitEventType: string | null;
  waitEvent: string | null;
  query: string;
  blockingPids: number[];
  ungrantedLocks: string[];
}

/** Polls PostgreSQL until the backend is waiting on a lock; the database, not timing, is the proof. */
async function waitForLockWait(pid: number): Promise<LockWait> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const row = (
      await db.$queryRaw<LockWait[]>`
        SELECT a.wait_event_type AS "waitEventType", a.wait_event AS "waitEvent", a.query,
               pg_blocking_pids(a.pid) AS "blockingPids",
               ARRAY(SELECT l.locktype || ':' || l.mode FROM pg_locks l
                      WHERE l.pid = a.pid AND NOT l.granted ORDER BY 1) AS "ungrantedLocks"
          FROM pg_stat_activity a
         WHERE a.pid = ${pid}`
    )[0];
    if (row?.waitEventType === 'Lock') return row;
    if (Date.now() > deadline) throw new Error(`backend ${String(pid)} never waited on a lock`);
    await new Promise((resolve) => setTimeout(resolve, 10)); // poll interval only, not evidence
  }
}

async function backendPid(tx: Prisma.TransactionClient): Promise<number> {
  return first(await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).pid;
}

describe('capability 2: FOR UPDATE and FOR SHARE through $queryRaw block a second transaction', () => {
  it('FOR UPDATE blocks a second FOR UPDATE until the first commits', async () => {
    await db.spikeCounter.create({ data: { id: 20, value: 0 } });
    const aHolds = deferred<number>();
    const releaseA = deferred<undefined>();
    const bStarted = deferred<number>();

    const txA = db.$transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.$queryRaw`SELECT id FROM spike_counters WHERE id = 20 FOR UPDATE`;
      await tx.$executeRaw`UPDATE spike_counters SET value = value + 1 WHERE id = 20`;
      aHolds.resolve(pid);
      await releaseA.promise;
    });
    const aPid = await aHolds.promise;

    let bFinished = false;
    const txB = db
      .$transaction(async (tx) => {
        bStarted.resolve(await backendPid(tx));
        const rows = await tx.$queryRaw<{ value: number }[]>`
          SELECT value FROM spike_counters WHERE id = 20 FOR UPDATE`;
        return first(rows).value;
      })
      .finally(() => {
        bFinished = true;
      });
    const bPid = await bStarted.promise;

    const wait = await waitForLockWait(bPid);
    evidence('capability 2: FOR UPDATE wait', { aPid, bPid, wait });
    expect(wait.blockingPids).toEqual([aPid]);
    expect(wait.ungrantedLocks.length).toBeGreaterThan(0);
    expect(bFinished).toBe(false);

    releaseA.resolve(undefined);
    await txA;
    // B was released by A's commit and read the committed increment.
    await expect(txB).resolves.toBe(1);
  });

  it('FOR SHARE admits another FOR SHARE but blocks an UPDATE', async () => {
    await db.spikeCounter.create({ data: { id: 21, value: 0 } });
    const aHolds = deferred<number>();
    const releaseA = deferred<undefined>();
    const cStarted = deferred<number>();

    const txA = db.$transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.$queryRaw`SELECT id FROM spike_counters WHERE id = 21 FOR SHARE`;
      aHolds.resolve(pid);
      await releaseA.promise;
    });
    const aPid = await aHolds.promise;

    // A second shared lock completes while A still holds its own.
    const shared = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ value: number }[]>`
        SELECT value FROM spike_counters WHERE id = 21 FOR SHARE`;
      return first(rows).value;
    });
    expect(shared).toBe(0);

    const txC = db.$transaction(async (tx) => {
      cStarted.resolve(await backendPid(tx));
      return tx.$executeRaw`UPDATE spike_counters SET value = 5 WHERE id = 21`;
    });
    const cPid = await cStarted.promise;

    const wait = await waitForLockWait(cPid);
    evidence('capability 2: FOR SHARE blocks UPDATE', { aPid, cPid, wait });
    expect(wait.blockingPids).toEqual([aPid]);

    releaseA.resolve(undefined);
    await txA;
    await expect(txC).resolves.toBe(1);
    expect(first(await db.spikeCounter.findMany({ where: { id: 21 } })).value).toBe(5);
  });
});

describe('capability 3: hand-written migration objects', () => {
  it('created the partial unique index, deferrable unique constraint, CHECKs and trigger', async () => {
    const objects = await rawObjects(db);
    evidence('capability 3: raw objects', objects);
    const byName = new Map(objects.map((o) => [o.name, o.definition]));
    expect(byName.get('index spike_memberships_current_key')).toContain(
      "WHERE (status <> 'ENDED'::spike_membership_status)",
    );
    expect(byName.get('constraint spike_cards_board_status_position_key')).toContain(
      'UNIQUE (board_id, status, column_position) DEFERRABLE INITIALLY DEFERRED',
    );
    expect(byName.get('constraint spike_workspaces_name_check')).toContain('CHECK');
    expect(byName.get('constraint spike_cards_outcome_check')).toContain('CHECK');
    expect(byName.get('trigger spike_workspaces_freeze_review_required')).toContain(
      'BEFORE UPDATE ON public.spike_workspaces',
    );
  });

  it('enforces the partial unique index only for current rows', async () => {
    const workspaceId = '00000000-0000-7000-8000-000000000301';
    const userId = '00000000-0000-7000-8000-000000000302';
    await db.spikeWorkspace.create({
      data: { id: workspaceId, name: 'W3', reviewRequired: false },
    });
    const membership = (n: number, status: 'ACTIVE' | 'ENDED') =>
      db.spikeMembership.create({
        data: {
          id: `00000000-0000-7000-8000-00000000031${String(n)}`,
          workspaceId,
          userId,
          status,
        },
      });

    await membership(1, 'ENDED');
    await membership(2, 'ENDED');
    await membership(3, 'ACTIVE');
    const duplicate = await rejectionOf(membership(4, 'ACTIVE'));
    evidence('capability 3: partial unique violation', sqlState(duplicate));
    expect(sqlState(duplicate)).toBe('23505');
  });

  it('defers the unique order constraint to commit', async () => {
    const boardId = '00000000-0000-7000-8000-000000000321';
    const cardA = '00000000-0000-7000-8000-000000000322';
    const cardB = '00000000-0000-7000-8000-000000000323';
    await db.spikeWorkspace.create({ data: { id: boardId, name: 'B3', reviewRequired: false } });
    await db.spikeCard.createMany({
      data: [
        { id: cardA, boardId, status: 'TO_DO', columnPosition: 1 },
        { id: cardB, boardId, status: 'TO_DO', columnPosition: 2 },
      ],
    });

    // A swap passes only because the duplicate in between is checked at commit.
    await db.$transaction(async (tx) => {
      await tx.spikeCard.update({ where: { id: cardA }, data: { columnPosition: 2 } });
      await tx.spikeCard.update({ where: { id: cardB }, data: { columnPosition: 1 } });
    });
    const order = await db.spikeCard.findMany({
      where: { boardId },
      orderBy: { columnPosition: 'asc' },
    });
    expect(order.map((c) => c.id)).toEqual([cardB, cardA]);

    // Control: the same swap with the constraint made IMMEDIATE fails at the first statement.
    const immediate = await rejectionOf(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SET CONSTRAINTS spike_cards_board_status_position_key IMMEDIATE`;
        await tx.spikeCard.update({ where: { id: cardB }, data: { columnPosition: 2 } });
      }),
    );
    // A duplicate still left at commit is rejected.
    const atCommit = await rejectionOf(
      db.$transaction(async (tx) => {
        await tx.spikeCard.update({ where: { id: cardB }, data: { columnPosition: 2 } });
      }),
    );
    evidence('capability 3: deferred unique', {
      immediate: sqlState(immediate),
      atCommit: sqlState(atCommit),
    });
    expect(sqlState(immediate)).toBe('23505');
    expect(sqlState(atCommit)).toBe('23505');
  });

  it('enforces the CHECK constraints and the trigger', async () => {
    const workspaceId = '00000000-0000-7000-8000-000000000331';
    await db.spikeWorkspace.create({ data: { id: workspaceId, name: 'W', reviewRequired: false } });

    const blank = await rejectionOf(
      db.spikeWorkspace.update({ where: { id: workspaceId }, data: { name: '   ' } }),
    );
    const outcome = await rejectionOf(
      db.spikeCard.create({
        data: {
          id: '00000000-0000-7000-8000-000000000332',
          boardId: workspaceId,
          status: 'DONE',
          columnPosition: 1,
        },
      }),
    );

    // Before the first card the flag may change; afterwards the trigger rejects it.
    await db.spikeWorkspace.update({ where: { id: workspaceId }, data: { reviewRequired: true } });
    await db.spikeWorkspace.update({
      where: { id: workspaceId },
      data: { firstCardCreatedAt: new Date() },
    });
    const frozen = await rejectionOf(
      db.spikeWorkspace.update({ where: { id: workspaceId }, data: { reviewRequired: false } }),
    );
    const stored = await db.spikeWorkspace.findUniqueOrThrow({ where: { id: workspaceId } });

    evidence('capability 3: CHECK and trigger', {
      blank: sqlState(blank),
      outcome: sqlState(outcome),
      frozen: { state: sqlState(frozen), message: String(frozen) },
    });
    expect(sqlState(blank)).toBe('23514');
    expect(sqlState(outcome)).toBe('23514');
    expect(sqlState(frozen)).toBe('23514');
    expect(String(frozen)).toContain('review_required is frozen once a card exists');
    expect(stored.reviewRequired).toBe(true);
  });
});

describe('capability 4: pg_xact_commit_timestamp(xmin)', () => {
  it('returns the commit time of a committed row, and NULL before commit', async () => {
    const before = first(
      await db.$queryRaw<{ at: string }[]>`SELECT clock_timestamp()::text AS at`,
    ).at;

    const insideTx = await db.$transaction(async (tx) => {
      await tx.spikeCounter.create({ data: { id: 40, value: 1 } });
      return first(
        await tx.$queryRaw<{ committedAt: string | null }[]>`
          SELECT pg_xact_commit_timestamp(xmin)::text AS "committedAt"
            FROM spike_counters WHERE id = 40`,
      ).committedAt;
    });

    const row = first(
      await db.$queryRaw<{ committedAt: string | null; inWindow: boolean }[]>`
        SELECT pg_xact_commit_timestamp(xmin)::text AS "committedAt",
               pg_xact_commit_timestamp(xmin) > ${before}::timestamptz
                 AND pg_xact_commit_timestamp(xmin) <= clock_timestamp() AS "inWindow"
          FROM spike_counters WHERE id = 40`,
    );

    evidence('capability 4', { before, insideTx, row });
    expect(insideTx).toBeNull();
    expect(row.committedAt).not.toBeNull();
    expect(row.inWindow).toBe(true);
  });
});

describe('capability 5: clock_timestamp() inside a transaction', () => {
  it('advances within the transaction while now() stays at the transaction start', async () => {
    const samples = await db.$transaction(async (tx) => {
      const sample = async () =>
        first(
          await tx.$queryRaw<{ clock: string; now: string }[]>`
            SELECT clock_timestamp()::text AS clock, now()::text AS now`,
        );
      const s1 = await sample();
      const s2 = await sample();
      const compared = first(
        await tx.$queryRaw<{ increasing: boolean; afterStart: boolean }[]>`
          SELECT ${s1.clock}::timestamptz < ${s2.clock}::timestamptz AS increasing,
                 ${s1.clock}::timestamptz > now() AS "afterStart"`,
      );
      return { s1, s2, ...compared };
    });

    evidence('capability 5', samples);
    expect(samples.s1.now).toBe(samples.s2.now);
    expect(samples.increasing).toBe(true);
    expect(samples.afterStart).toBe(true);
  });
});

describe('capability 6: interactive transaction timeout', () => {
  it('rolls back a transaction that outlives the per-call timeout', async () => {
    const started = Date.now();
    const error = await rejectionOf(
      db.$transaction(
        async (tx) => {
          await tx.spikeCounter.create({ data: { id: 60, value: 1 } });
          await tx.$queryRaw`SELECT pg_sleep(1)::text`;
          await tx.spikeCounter.update({ where: { id: 60 }, data: { value: 2 } });
        },
        { timeout: 300 },
      ),
    );
    const elapsedMs = Date.now() - started;

    const committed = await db.spikeCounter.findMany({ where: { id: 60 } });
    const openTransactions = first(
      await db.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
    ).count;

    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
    evidence('capability 6: per-call timeout', {
      code,
      message: String(error),
      elapsedMs,
      committed,
      openTransactions,
    });
    expect(code).toBe('P2028');
    expect(committed).toEqual([]);
    expect(openTransactions).toBe(0);
    // Finding: the timeout is enforced by the client between statements. It does not cancel a
    // statement already running in PostgreSQL: the 1 s sleep ran to completion before the error.
    expect(elapsedMs).toBeGreaterThanOrEqual(1_000);
  });

  it('applies the client-wide default, and a per-call value overrides it', async () => {
    const shortDefault = new PrismaClient({
      adapter: new PrismaPg({ connectionString: SPIKE_URL }),
      transactionOptions: { timeout: 300 },
    });
    try {
      const slowBody = async (tx: Prisma.TransactionClient) => {
        await tx.$queryRaw`SELECT pg_sleep(0.6)::text`;
        return 'committed';
      };
      const byDefault = await rejectionOf(shortDefault.$transaction(slowBody));
      const overridden = await shortDefault.$transaction(slowBody, { timeout: 5_000 });

      const code =
        byDefault instanceof Prisma.PrismaClientKnownRequestError ? byDefault.code : undefined;
      evidence('capability 6: default and override', { code, overridden });
      expect(code).toBe('P2028');
      expect(overridden).toBe('committed');
    } finally {
      await shortDefault.$disconnect();
    }
  });
});

describe('capability 7: generated migrations leave the raw objects alone', () => {
  const generated = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== FIRST_MIGRATION)
    .map((entry) => entry.name);

  it('has exactly one generated migration after 0001, with no DROP and no raw object named', () => {
    expect(generated).toHaveLength(1);
    const sql = readFileSync(path.join(MIGRATIONS_DIR, first(generated), 'migration.sql'), 'utf8');
    const rawNames = [
      'citext',
      'spike_workspaces_name_check',
      'spike_workspaces_freeze_review_required',
      'spike_memberships_current_key',
      'spike_cards_board_status_position_key',
      'spike_cards_outcome_check',
      'spike_card_changes_card_id_fkey',
      'spike_cards_outcome_change_id_fkey',
      'spike_invitations_pending_key',
      'spike_invitations_meta_source_idx',
    ];
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(rawNames.filter((name) => sql.includes(name))).toEqual([]);
  });

  it('regenerates the same SQL from 0001 and the changed schema', async () => {
    const regenerated = await runPrisma([
      'migrate',
      'diff',
      '--from-migrations',
      tempMigrationsDir,
      '--to-schema',
      SCHEMA_FILE,
      '--script',
    ]);
    const committed = readFileSync(
      path.join(MIGRATIONS_DIR, first(generated), 'migration.sql'),
      'utf8',
    );
    // migrate dev prefixes a data-loss warning comment; the statements must be identical.
    const statements = (sql: string) =>
      sql
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line !== '')
        .join('\n');
    evidence('capability 7: regenerated', regenerated);
    expect(regenerated.code).toBe(0);
    expect(statements(regenerated.stdout)).toBe(statements(committed));
  });

  it('leaves no drift after both migrations, so the next migration starts empty', async () => {
    const drift = await runPrisma([
      'migrate',
      'diff',
      '--from-config-datasource',
      '--to-schema',
      SCHEMA_FILE,
      '--script',
      '--exit-code',
    ]);
    evidence('capability 7: drift', drift);
    expect(drift.code).toBe(0);
    expect(drift.stdout).toContain('This is an empty migration.');
  });

  it('keeps every raw object identical before and after the generated migration', async () => {
    const after = await rawObjects(db);
    evidence('capability 7: raw objects after 0001', rawObjectsAfterFirstMigration);
    expect(rawObjectsAfterFirstMigration).toHaveLength(12);
    expect(after).toEqual(rawObjectsAfterFirstMigration);
  });
});

describe('capability 8: deferrable foreign-key cycle with ON DELETE CASCADE (ERD §5.1)', () => {
  const boardId = '00000000-0000-7000-8000-000000000801';

  async function createCycle(cardId: string, changeId: string): Promise<void> {
    // Card first, pointing at a change that does not exist yet: legal until commit.
    await db.$transaction(async (tx) => {
      await tx.spikeCard.create({
        data: { id: cardId, boardId, status: 'DONE', columnPosition: 1, outcomeChangeId: changeId },
      });
      await tx.spikeCardChange.create({ data: { id: changeId, cardId, kind: 'COMPLETED' } });
    });
  }

  async function remaining(cardId: string, changeId: string) {
    return {
      cards: await db.spikeCard.count({ where: { id: cardId } }),
      changes: await db.spikeCardChange.count({ where: { id: changeId } }),
    };
  }

  beforeAll(async () => {
    await db.spikeWorkspace.create({ data: { id: boardId, name: 'B8', reviewRequired: false } });
  });

  it('deletes card then change (cascade) in one transaction', async () => {
    const cardId = '00000000-0000-7000-8000-000000000811';
    const changeId = '00000000-0000-7000-8000-000000000812';
    await createCycle(cardId, changeId);
    await db.$transaction(async (tx) => {
      await tx.spikeCard.delete({ where: { id: cardId } });
    });
    const left = await remaining(cardId, changeId);
    evidence('capability 8: card first', left);
    expect(left).toEqual({ cards: 0, changes: 0 });
  });

  it('deletes change then card in one transaction', async () => {
    const cardId = '00000000-0000-7000-8000-000000000821';
    const changeId = '00000000-0000-7000-8000-000000000822';
    await createCycle(cardId, changeId);
    await db.$transaction(async (tx) => {
      await tx.spikeCardChange.delete({ where: { id: changeId } });
      await tx.spikeCard.delete({ where: { id: cardId } });
    });
    const left = await remaining(cardId, changeId);
    evidence('capability 8: change first', left);
    expect(left).toEqual({ cards: 0, changes: 0 });
  });

  it('still rejects at commit a change deleted without its card (control)', async () => {
    const cardId = '00000000-0000-7000-8000-000000000831';
    const changeId = '00000000-0000-7000-8000-000000000832';
    await createCycle(cardId, changeId);
    const error = await rejectionOf(
      db.$transaction(async (tx) => {
        await tx.spikeCardChange.delete({ where: { id: changeId } });
      }),
    );
    const left = await remaining(cardId, changeId);
    evidence('capability 8: control', { state: sqlState(error), left });
    expect(sqlState(error)).toBe('23503');
    expect(left).toEqual({ cards: 1, changes: 1 });
  });
});

describe('capability 9: REPEATABLE READ, READ ONLY interactive transaction', () => {
  it('reads one snapshot and rejects writes', async () => {
    await db.spikeCounter.create({ data: { id: 90, value: 1 } });
    let inside: Record<string, unknown> = {};

    const error = await rejectionOf(
      db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          const settings = first(
            await tx.$queryRaw<{ isolation: string; readOnly: string }[]>`
              SELECT current_setting('transaction_isolation') AS isolation,
                     current_setting('transaction_read_only') AS "readOnly"`,
          );
          const before = first(await tx.spikeCounter.findMany({ where: { id: 90 } })).value;
          await db.spikeCounter.update({ where: { id: 90 }, data: { value: 2 } });
          const after = first(await tx.spikeCounter.findMany({ where: { id: 90 } })).value;
          inside = { ...settings, before, after };
          await tx.$executeRaw`UPDATE spike_counters SET value = 3 WHERE id = 90`;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      ),
    );
    const committed = first(await db.spikeCounter.findMany({ where: { id: 90 } })).value;

    evidence('capability 9', { inside, writeError: sqlState(error), committed });
    expect(inside).toEqual({ isolation: 'repeatable read', readOnly: 'on', before: 1, after: 1 });
    expect(sqlState(error)).toBe('25006');
    expect(committed).toBe(2);
  });
});

describe('capability 10: COALESCE partial unique index, citext, JSON expression index', () => {
  const organizationId = '00000000-0000-7000-8000-000000001001';
  const workspaceId = '00000000-0000-7000-8000-000000001002';
  let next = 0;
  const invite = (
    email: string,
    scope: string | null,
    role: 'OWNER' | 'MEMBER' = 'MEMBER',
    status: 'PENDING' | 'EXPIRED' = 'PENDING',
  ) => {
    next += 1;
    return db.spikeInvitation.create({
      data: {
        id: `00000000-0000-7000-8000-0000000010${String(10 + next)}`,
        organizationId,
        workspaceId: scope,
        email,
        role,
        status,
        meta: { source: next % 2 === 0 ? 'resend' : 'invite' },
      },
    });
  };

  it('allows one pending invitation per scope, email and role, NULL scope included', async () => {
    await invite('ana@example.test', null);
    const sameOrgScope = await rejectionOf(invite('ana@example.test', null));
    const otherCase = await rejectionOf(invite('ANA@Example.TEST', null));
    await invite('ana@example.test', workspaceId); // workspace scope differs from organization scope
    await invite('ana@example.test', null, 'OWNER'); // role differs
    await invite('ana@example.test', null, 'MEMBER', 'EXPIRED'); // not pending

    evidence('capability 10: COALESCE partial unique', {
      sameOrgScope: sqlState(sameOrgScope),
      otherCase: sqlState(otherCase),
    });
    expect(sqlState(sameOrgScope)).toBe('23505');
    expect(sqlState(otherCase)).toBe('23505');
  });

  it('compares citext case-insensitively through the client', async () => {
    const found = await db.spikeInvitation.findMany({
      where: { email: 'ANA@EXAMPLE.TEST', status: 'PENDING' },
      orderBy: { id: 'asc' },
    });
    const type = first(
      await db.$queryRaw<{ type: string }[]>`
        SELECT pg_typeof(email)::text AS type FROM spike_invitations LIMIT 1`,
    ).type;
    evidence('capability 10: citext', { type, matches: found.length });
    expect(type).toBe('citext');
    expect(found.length).toBe(3);
  });

  it('uses the JSON expression index for a matching predicate', async () => {
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      return tx.$queryRaw<{ 'QUERY PLAN': string }[]>`
        EXPLAIN SELECT id FROM spike_invitations WHERE meta ->> 'source' = 'resend'`;
    });
    const lines = plan.map((row) => row['QUERY PLAN']);
    evidence('capability 10: expression index plan', lines);
    expect(lines.join('\n')).toContain('spike_invitations_meta_source_idx');
  });
});
