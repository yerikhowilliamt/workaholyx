// The runbook's check of the deletion intents before the restore tool runs (System Design §5.4.4
// step 4): every container on the host can write the deletion journal, so an intent is trusted
// only when the pre-restore copy shows that the card's purge was authorized, by its request or
// its deletion record. The SQL and the block that runs the check and then the tool are not written
// here: they are read out of the runbook, so a change to the documented text is a change to this
// test. The dump is restored with pg_restore into a second harness database, which plays the
// restored database; this worker's database, changed after the dump, plays the pre-restore copy.
// The block runs in bash with stand-ins for `aws` (the journal listing) and `docker`: its psql
// goes to the Compose PostgreSQL, and the tool's line only records that it ran.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { OperationsStorage, StorageService } from '../../src/common/storage/storage.service';
import { createPurgeCardHandler } from '../../src/modules/jobs/purge-card.handler';
import { databaseUrl } from '../integration/global-setup';
import { testDatabaseName, workerKey } from '../integration/database';
import { BUILD_AND_START_TIMEOUT_MS } from '../support/api-process';
import {
  authorizePurge,
  claimPurgeJob,
  deletionScene,
  preparedCard,
  purgeReadyCard,
  requestDeletion,
} from '../support/deletion-scene';
import { appGet, setupGovernanceApp, testDb } from '../support/governance-app';
import {
  dumpDatabase,
  restoreDatabase,
  runPsql,
  setupRestoreTool,
  toolGet,
} from '../support/restore';

jest.setTimeout(BUILD_AND_START_TIMEOUT_MS);

setupGovernanceApp();
setupRestoreTool();

const restored = testDatabaseName(`intents_${workerKey()}`);
const REPOSITORY = join(__dirname, '../../../..');
const RUNBOOK = join(REPOSITORY, 'docs/deployment.md');
// The flags of the runbook's command: only the rows reach the output.
const FLAGS = ['-q', '-A', '-t'];

/** The `n`th heredoc of the runbook that ends with `CHECK`, as the operator passes it to psql. */
function runbookCheck(n: number): string {
  const lines = readFileSync(RUNBOOK, 'utf8').split('\n');
  const starts = lines.flatMap((line, index) => (line.endsWith("<<'CHECK'") ? [index] : []));
  const start = starts[n];
  if (start === undefined) throw new Error(`The runbook holds no check number ${String(n)}.`);
  const end = lines.findIndex((line, index) => index > start && line.trim() === 'CHECK');
  const indent = (lines[start + 1] ?? '').length - (lines[start + 1] ?? '').trimStart().length;
  return lines
    .slice(start + 1, end)
    .map((line) => line.slice(indent))
    .join('\n');
}

/** The card IDs the check prints for the intents of `cardIds`, in its order. */
async function check(cardIds: readonly string[]): Promise<string[]> {
  const output = await runPsql(
    restored,
    { source: testDb().name, ids: cardIds.join(',') },
    runbookCheck(0),
    FLAGS,
  );
  return output.split('\n').filter((line) => line !== '');
}

async function inRestored<T>(sql: string, values: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: databaseUrl(restored) });
  await client.connect();
  try {
    return (await client.query(sql, values)).rows as T[];
  } finally {
    await client.end();
  }
}

let cards: {
  live: string;
  pending: string;
  authorized: string;
  purged: string;
  absent: string;
};

beforeAll(async () => {
  // In the backup: a card nobody asked to delete, one whose request is still pending, one whose
  // request is authorized after the backup and one purged after it.
  const s = await deletionScene();
  const live = (await preparedCard(s)).cardId;
  const pending = (await preparedCard(s)).cardId;
  expect((await requestDeletion(s, pending)).status).toBe(200);
  const authorized = (await preparedCard(s)).cardId;
  expect((await requestDeletion(s, authorized)).status).toBe(200);
  const purged = (await purgeReadyCard(s)).cardId;
  const dump = await dumpDatabase(testDb().name);

  // After the backup, in what becomes the pre-restore copy.
  await authorizePurge(authorized);
  const purge = createPurgeCardHandler({
    prisma: testDb().prisma,
    storage: appGet(StorageService),
    operations: toolGet(OperationsStorage),
    journal: CONFIGURED_VALUES.deletionJournal,
  });
  expect(await purge(await claimPurgeJob(purged))).toEqual({ outcome: 'succeeded' });
  const absent = (await preparedCard(s)).cardId;

  await restoreDatabase(restored, dump);
  cards = { live, pending, authorized, purged, absent };
}, BUILD_AND_START_TIMEOUT_MS);

describe('the deletion intent check of the runbook', () => {
  it('passes an intent whose purge the copy authorized', async () => {
    expect(await check([cards.authorized])).toEqual([]);
  });

  it('passes an intent whose card the copy already purged, which the restored database holds', async () => {
    expect(await inRestored('SELECT 1 FROM cards WHERE id = $1', [cards.purged])).toHaveLength(1);
    expect(await check([cards.purged])).toEqual([]);
  });

  it('names a planted intent for a live card', async () => {
    expect(await check([cards.live])).toEqual([cards.live]);
  });

  it('names an intent whose deletion request is only pending', async () => {
    expect(await check([cards.pending])).toEqual([cards.pending]);
  });

  it('ignores an intent whose card the restored database lacks', async () => {
    expect(await check([cards.absent])).toEqual([]);
  });

  it('prints nothing for an empty journal', async () => {
    expect(await check([])).toEqual([]);
  });

  it('names exactly the unbacked intents of a mixed journal and writes nothing', async () => {
    const all = Object.values(cards);
    const before = await inRestored<{ n: string }>('SELECT count(*) AS n FROM cards');
    expect(await check(all)).toEqual([cards.live, cards.pending].sort());
    expect(await inRestored("SELECT 1 FROM pg_extension WHERE extname = 'dblink'")).toEqual([]);
    expect(await inRestored<{ n: string }>('SELECT count(*) AS n FROM cards')).toEqual(before);
  });
});

/**
 * The nth `( set -o pipefail` block of the runbook, as the operator runs it, with the snapshot
 * time filled in: 0 is restore step 7, 1 the list for a lost host.
 */
function runbookBlock(n: number): string {
  const lines = readFileSync(RUNBOOK, 'utf8').split('\n');
  const starts = lines.flatMap((line, index) =>
    line.trim() === '( set -o pipefail' ? [index] : [],
  );
  const start = starts[n] ?? -1;
  // The block is the rest of its code fence.
  const end = lines.findIndex((line, index) => index > start && line.trim() === '```') - 1;
  if (start === -1 || end < start) throw new Error(`The runbook holds no block ${String(n)}.`);
  const indent = (lines[start] ?? '').length - (lines[start] ?? '').trimStart().length;
  return lines
    .slice(start, end + 1)
    .map((line) => line.slice(indent))
    .join('\n')
    .replaceAll('<finishedAt>', '20261218T095712Z');
}

// `aws` prints the keys of $AWS_KEYS (or "None", as the CLI does for an empty prefix) when it is
// asked for the bucket named in the test's app.env, and fails otherwise;
// `docker` sends psql to the Compose PostgreSQL with the harness role and databases, and records
// a run of the tool in $TOOL_LOG, exiting with $TOOL_EXIT.
const AWS_SHIM = `#!/bin/bash
if [ -n "$AWS_FAIL" ]; then echo 'An error occurred (AccessDenied)' >&2; exit 254; fi
case " $* " in *" --bucket \${BUCKET} "*) ;; *) echo 'An error occurred (NoSuchBucket)' >&2; exit 254 ;; esac
if [ -z "$AWS_KEYS" ]; then echo None; else printf '%s\\n' "$AWS_KEYS"; fi
`;
const DOCKER_SHIM = `#!/bin/bash
case " $* " in
  *" dist/restore.js "*) echo "$*" >> "$TOOL_LOG"; exit "\${TOOL_EXIT:-0}" ;;
esac
args=()
previous=
for arg in "\${@:7}"; do
  case "$previous/$arg" in
    -U/*) args+=("$DB_ROLE") ;;
    -d/*) args+=("$DB_PLACE") ;;
    */source=workaholyx_before_restore) args+=("source=$SOURCE_DB") ;;
    *) args+=("$arg") ;;
  esac
  previous=$arg
done
cd "$REPOSITORY" && exec "$REAL_DOCKER" compose exec -T postgres "\${args[@]}"
`;

let shims: string;
let toolLog: string;

beforeAll(() => {
  shims = mkdtempSync(join(tmpdir(), 'restore-block-'));
  toolLog = join(shims, 'tool.log');
  writeFileSync(join(shims, 'aws'), AWS_SHIM);
  writeFileSync(join(shims, 'docker'), DOCKER_SHIM);
  chmodSync(join(shims, 'aws'), 0o755);
  chmodSync(join(shims, 'docker'), 0o755);
});

afterAll(() => {
  rmSync(shims, { recursive: true, force: true });
});

const BUCKET = 'workaholyx-operations-test';

/**
 * Runs block `n` of the runbook in a fresh shell; `keys` are the journal keys the listing prints,
 * `appEnv` the host's app.env.
 */
function block(
  keys: readonly string[],
  env: Readonly<Record<string, string>> = {},
  { n = 0, appEnv = `S3_REGION=ap-southeast-1\nS3_BUCKET_OPERATIONS=${BUCKET}\n` } = {},
): { status: number | null; output: string; toolRuns: string[] } {
  rmSync(toolLog, { force: true });
  writeFileSync(join(shims, 'app.env'), appEnv);
  const result = spawnSync('bash', ['-c', runbookBlock(n)], {
    cwd: shims,
    encoding: 'utf8',
    env: {
      PATH: `${shims}:${process.env.PATH ?? ''}`,
      REAL_DOCKER: execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim(),
      REPOSITORY,
      DB_ROLE: new URL(testDb().url).username,
      DB_PLACE: restored,
      SOURCE_DB: testDb().name,
      TOOL_LOG: toolLog,
      AWS_KEYS: keys.join('\t'),
      BUCKET,
      ...env,
    },
  });
  let toolRuns: string[] = [];
  try {
    toolRuns = readFileSync(toolLog, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
  } catch {
    // No log: the tool never ran.
  }
  return { status: result.status, output: result.stdout + result.stderr, toolRuns };
}

const intent = (cardId: string) => `deletion-journal/${cardId}/intent`;

describe('the block of the runbook that checks and then runs the tool', () => {
  it('never starts the tool when the check names a card, and exits 5 naming it', () => {
    const run = block([
      intent(cards.authorized),
      intent(cards.live),
      `deletion-journal/${cards.live}/complete`,
    ]);
    expect(run.status).toBe(5);
    expect(run.output).toContain(cards.live);
    expect(run.output).not.toContain(cards.authorized);
    expect(run.toolRuns).toEqual([]);
  });

  it('starts the tool once when every intent is backed, and returns its exit code', () => {
    for (const code of ['0', '2']) {
      const run = block([intent(cards.authorized), intent(cards.purged), intent(cards.absent)], {
        TOOL_EXIT: code,
      });
      expect(run.status).toBe(Number(code));
      expect(run.toolRuns).toEqual([
        expect.stringContaining('dist/restore.js --snapshot-finished-at 20261218T095712Z'),
      ]);
    }
  });

  it('starts the tool for an empty journal', () => {
    const run = block([]);
    expect(run.status).toBe(0);
    expect(run.toolRuns).toHaveLength(1);
  });

  it('stops at 6 without the tool when app.env names no operations bucket', () => {
    const run = block([intent(cards.authorized)], {}, { appEnv: 'S3_REGION=ap-southeast-1\n' });
    expect(run.status).toBe(6);
    expect(run.toolRuns).toEqual([]);
  });

  it('skips a key the tool would skip, so a malformed key cannot break the check', () => {
    const run = block([intent(cards.live), 'deletion-journal/-/intent']);
    expect(run.status).toBe(5);
    expect(run.output).toContain(cards.live);
    expect(run.toolRuns).toEqual([]);
  });

  it('stops at 6 without the tool when the listing fails', () => {
    const run = block([intent(cards.live)], { AWS_FAIL: '1' });
    expect(run.status).toBe(6);
    expect(run.toolRuns).toEqual([]);
  });

  it('stops at 6 without the tool when the check fails', () => {
    const run = block([intent(cards.authorized)], { SOURCE_DB: 'workaholyx_no_such_copy' });
    expect(run.status).toBe(6);
    expect(run.toolRuns).toEqual([]);
  });

  it('is what every run of the tool in the runbook goes through', () => {
    const text = readFileSync(RUNBOOK, 'utf8');
    const procedure = text.slice(text.indexOf('### 3.10 '), text.indexOf('### 3.11 '));
    // One command line starts the tool, the block's; the prose may name the tool.
    expect(procedure.match(/ run .* node dist\/restore\.js/g)).toHaveLength(1);
    expect(procedure).not.toMatch(/(?<!be )run again|run the tool again|same command again/i);
  });
});

describe('the list of the runbook for a lost host', () => {
  it('names, from a fresh shell, every card of the intents that the restored database holds', () => {
    const run = block(Object.values(cards).map(intent), {}, { n: 1 });
    expect(run.status).toBe(0);
    expect(run.output.split('\n').filter((line) => line !== '')).toEqual(
      [cards.live, cards.pending, cards.authorized, cards.purged].sort(),
    );
    expect(run.toolRuns).toEqual([]);
  });

  it('says that it listed nothing when the listing fails', () => {
    const run = block([intent(cards.live)], { AWS_FAIL: '1' }, { n: 1 });
    expect(run.output).toContain('restore.intent_list failed');
    expect(run.output).not.toContain(cards.live);
  });

  it('skips a malformed key and still names the cards', () => {
    const run = block([intent(cards.live), 'deletion-journal/-/intent'], {}, { n: 1 });
    expect(run.output.split('\n').filter((line) => line !== '')).toEqual([cards.live]);
  });
});
