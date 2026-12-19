// The runbook's check of the deletion intents before the restore tool runs (System Design §5.4.4
// step 4): every container on the host can write the deletion journal, so an intent is trusted
// only when the pre-restore copy shows that the card's purge was authorized, by its request or
// its deletion record. The SQL is not written here: it is read out of the runbook, so a change to
// the documented text is a change to this test. The dump is restored with pg_restore into a second
// harness database, which plays the restored database; this worker's database, changed after the
// dump, plays the pre-restore copy.
import { readFileSync } from 'node:fs';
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
const RUNBOOK = join(__dirname, '../../../../docs/deployment.md');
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

describe('the list of the runbook for a lost host', () => {
  it('names every card of the intents that the restored database holds', async () => {
    const output = await runPsql(
      restored,
      { ids: Object.values(cards).join(',') },
      runbookCheck(1),
      FLAGS,
    );
    expect(output.split('\n').filter((line) => line !== '')).toEqual(
      [cards.live, cards.pending, cards.authorized, cards.purged].sort(),
    );
  });
});
