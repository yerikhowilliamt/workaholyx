// B0.4 capability 7: after the hand-written migration, a schema change goes
// through `prisma migrate dev --create-only`, and the generated SQL leaves the
// raw objects alone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { type Client, createClient } from './db.js';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const migrationsDir = join(packageDir, 'prisma', 'migrations');
const schemaPath = join(packageDir, 'prisma', 'schema.prisma');
const RAW_MIGRATION = '20260925064914_raw_objects';

const RAW_INDEXES = [
  'spike_memberships_current_key',
  'spike_invitations_pending_key',
  'spike_jobs_payload_card_id_idx',
];
const RAW_CONSTRAINTS = [
  'spike_memberships_status_check',
  'spike_cards_title_nonblank_check',
  'spike_cards_outcome_check',
  'spike_cards_position_key',
];
const RAW_FKS = ['spike_cards_outcome_change_id_fkey', 'spike_card_changes_card_id_fkey'];
const RAW_TRIGGER = 'spike_memberships_role_guard';
const RAW_NAMES = [...RAW_INDEXES, ...RAW_CONSTRAINTS, ...RAW_FKS, RAW_TRIGGER];

function prisma(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(join(packageDir, 'node_modules', '.bin', 'prisma'), args, {
    cwd: packageDir,
    encoding: 'utf8',
    env: process.env,
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

function migrationsAfterRaw(): { name: string; sql: string }[] {
  return readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name > RAW_MIGRATION)
    .map((d) => ({
      name: d.name,
      sql: readFileSync(join(migrationsDir, d.name, 'migration.sql'), 'utf8'),
    }));
}

let db: Client;

before(() => {
  db = createClient();
});

after(async () => {
  await db.$disconnect();
});

void describe('capability 7: generated migrations leave raw objects untouched', () => {
  void it('a Prisma-generated migration exists after the raw one and changes the raw-object tables', () => {
    const later = migrationsAfterRaw();
    assert.ok(later.length >= 1, 'at least one generated migration follows the raw migration');
    const sql = later.map((m) => m.sql).join('\n');
    // It really touched the same tables (new columns), so the diff had a chance to rewrite them.
    for (const table of ['spike_cards', 'spike_memberships', 'spike_invitations', 'spike_jobs']) {
      assert.match(sql, new RegExp(`ALTER TABLE "${table}" ADD COLUMN`));
    }
  });

  void it('the generated SQL contains no DROP and never names a raw object', () => {
    for (const { name, sql } of migrationsAfterRaw()) {
      assert.doesNotMatch(sql, /\bDROP\b/i, `${name} drops something`);
      for (const raw of RAW_NAMES) {
        assert.ok(!sql.includes(raw), `${name} mentions raw object ${raw}`);
      }
    }
  });

  void it('every raw object still exists with its raw-only properties after all migrations', async () => {
    const indexes = await db.$queryRaw<{ name: string; def: string }[]>`
      SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE indexname = ANY(${RAW_INDEXES})`;
    const defs = new Map(indexes.map((i) => [i.name, i.def]));
    assert.match(
      defs.get('spike_memberships_current_key') ?? '',
      /WHERE \(status <> 'ENDED'::text\)/,
    );
    assert.match(defs.get('spike_invitations_pending_key') ?? '', /COALESCE\(workspace_id/);
    assert.match(defs.get('spike_jobs_payload_card_id_idx') ?? '', /payload ->> 'cardId'/);

    const constraints = await db.$queryRaw<
      { name: string; deferrable: boolean; deferred: boolean }[]
    >`
      SELECT conname AS name, condeferrable AS deferrable, condeferred AS deferred
      FROM pg_constraint WHERE conname = ANY(${[...RAW_CONSTRAINTS, ...RAW_FKS]})`;
    assert.equal(constraints.length, RAW_CONSTRAINTS.length + RAW_FKS.length);
    for (const name of ['spike_cards_position_key', ...RAW_FKS]) {
      const c = constraints.find((x) => x.name === name);
      assert.deepEqual([c?.deferrable, c?.deferred], [true, true], `${name} stays deferrable`);
    }

    const triggers = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_trigger WHERE tgname = ${RAW_TRIGGER} AND NOT tgisinternal`;
    assert.equal(triggers[0]?.n, 1n);
  });

  void it('no drift: migrations directory, schema and database agree', () => {
    const fromMigrations = prisma([
      'migrate',
      'diff',
      '--from-migrations',
      migrationsDir,
      '--to-schema',
      schemaPath,
      '--exit-code',
    ]);
    assert.equal(fromMigrations.status, 0, fromMigrations.output);

    const fromDatabase = prisma([
      'migrate',
      'diff',
      '--from-config-datasource',
      '--to-schema',
      schemaPath,
      '--exit-code',
    ]);
    assert.equal(fromDatabase.status, 0, fromDatabase.output);
  });

  void it('pitfall: without its @@unique declaration, Prisma would DROP the deferrable unique', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b04-cap7-'));
    try {
      const variant = join(dir, 'schema.prisma');
      const schema = readFileSync(schemaPath, 'utf8');
      const stripped = schema.replace(/^\s*@@unique\(\[boardId, status, columnPosition\].*$/m, '');
      assert.notEqual(stripped, schema, 'the @@unique line was found');
      writeFileSync(variant, stripped);
      const diff = prisma([
        'migrate',
        'diff',
        '--from-migrations',
        migrationsDir,
        '--to-schema',
        variant,
        '--script',
      ]);
      assert.equal(diff.status, 0, diff.output);
      assert.match(diff.output, /DROP INDEX "spike_cards_position_key"/);
      // Everything else raw is still left alone even in that case.
      for (const raw of RAW_NAMES.filter((n) => n !== 'spike_cards_position_key')) {
        assert.ok(!diff.output.includes(raw), `unexpected mention of ${raw}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
