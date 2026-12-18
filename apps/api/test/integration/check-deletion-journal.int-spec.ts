// The daily deletion-journal check (System Design §5.4.1, §5.4.2 "Completeness guarantee") on real
// PostgreSQL and the Compose MinIO: the CHECK_DELETION_JOURNAL handler heads the intent entry of
// every card purged within the journal's retention and logs one `deletion_journal.missing` line,
// with the card ID only, for each that is missing; a storage failure retries and logs no line.
// The maintenance tick enqueues the check once a UTC day of the database's clock. Deletion records
// are written as fixtures and a missing entry is one never written; other specs of the same
// database may leave records too, so a run's lines are read for this spec's cards only.
import { S3Client } from '@aws-sdk/client-s3';
import { AppConfig } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import {
  DEFAULT_STORAGE_TIME_LIMITS,
  OperationsStorage,
} from '../../src/common/storage/storage.service';
import {
  CHECK_JOURNAL_CODE,
  createCheckDeletionJournalHandler,
} from '../../src/modules/jobs/check-deletion-journal.handler';
import { putDeletionIntent } from '../../src/modules/jobs/deletion-journal';
import type { ClaimedJob } from '../../src/modules/jobs/job-runner';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  enqueueJournalCheck,
  MAINTENANCE_TICK_DEFAULTS,
  MaintenanceTick,
} from '../../src/modules/retention/maintenance-tick';
import { removeJournal } from '../support/deletion-scene';
import { insertCardDeletionRecord } from '../support/fixtures';
import { appGet, fixtureClient, setupGovernanceApp, testDb } from '../support/governance-app';

setupGovernanceApp();

const JOURNAL = CONFIGURED_VALUES.deletionJournal;
const DAY_MS = 86_400_000;
const written: string[] = [];

afterAll(async () => {
  await removeJournal(written);
});

const JOB: ClaimedJob = {
  id: uuidv7(),
  type: 'CHECK_DELETION_JOURNAL',
  payload: {},
  attempts: 1,
  maxAttempts: 8,
  leaseGeneration: 1n,
};

/** A logger whose lines the test keeps, parsed. */
function capture(): { logger: ApiLogger; lines: () => Record<string, unknown>[] } {
  const raw: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line) => void raw.push(line) }, WORKER_SERVICE),
  );
  return { logger, lines: () => raw.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

function handler(logger: ApiLogger, operations: OperationsStorage = appGet(OperationsStorage)) {
  return createCheckDeletionJournalHandler({
    prisma: testDb().prisma,
    operations,
    journal: JOURNAL,
    logger,
  });
}

/** A deletion record purged `ageMs` ago, with its intent entry when `withIntent`. */
async function record(options: { readonly ageMs?: number; readonly withIntent: boolean }) {
  const deletedAt = new Date(Date.now() - (options.ageMs ?? 60_000));
  const { cardId, workspaceId } = await insertCardDeletionRecord(fixtureClient(), { deletedAt });
  if (options.withIntent) {
    written.push(cardId);
    await putDeletionIntent(appGet(OperationsStorage), JOURNAL, {
      cardId,
      workspaceId,
      requestedByUserId: uuidv7(),
      authorizedAt: deletedAt,
      jobId: uuidv7(),
    });
  }
  return cardId;
}

/** The `deletion_journal.missing` lines that name one of `cardIds`. */
const missingOf = (lines: Record<string, unknown>[], cardIds: readonly string[]) =>
  lines.filter(
    (line) => line.event === 'deletion_journal.missing' && cardIds.includes(line.cardId as string),
  );

describe('the check', () => {
  it('logs one line per card whose intent entry is missing, with the card ID only, and succeeds', async () => {
    const missing = await record({ withIntent: false });
    const present = await record({ withIntent: true });
    const { logger, lines } = capture();

    expect(await handler(logger)(JOB)).toEqual({ outcome: 'succeeded' });

    const found = missingOf(lines(), [missing, present]);
    expect(found.map(({ cardId }) => cardId)).toEqual([missing]);
    // The line names no other ID than its card: no workspace, no requester, no key.
    const text = JSON.stringify(found[0]);
    const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g);
    expect(uuids).toEqual([missing]);
    expect(text).not.toContain('deletion-journal/');
    expect(found[0]).toMatchObject({ level: 50 });
  });

  it('logs nothing for cards whose intent entries are all present', async () => {
    const present = [await record({ withIntent: true }), await record({ withIntent: true })];
    const { logger, lines } = capture();

    expect(await handler(logger)(JOB)).toEqual({ outcome: 'succeeded' });

    expect(missingOf(lines(), present)).toEqual([]);
  });

  it('checks a record purged inside the retention and leaves one purged before it', async () => {
    const inside = await record({
      ageMs: JOURNAL.retentionSeconds * 1000 - DAY_MS,
      withIntent: false,
    });
    const outside = await record({
      ageMs: JOURNAL.retentionSeconds * 1000 + DAY_MS,
      withIntent: false,
    });
    const { logger, lines } = capture();

    expect(await handler(logger)(JOB)).toEqual({ outcome: 'succeeded' });

    expect(missingOf(lines(), [inside, outside]).map(({ cardId }) => cardId)).toEqual([inside]);
  });

  it('retries on a storage failure that is no missing entry, and logs no missing line', async () => {
    const missing = await record({ withIntent: false });
    const dead = new S3Client({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'fake-key-id-check', secretAccessKey: 'fake-secret-check' },
      maxAttempts: 1,
    });
    const failing = new OperationsStorage(
      dead,
      process.env.S3_BUCKET_OPERATIONS ?? '',
      DEFAULT_STORAGE_TIME_LIMITS,
      appGet(ApiLogger),
    );
    const { logger, lines } = capture();

    expect(await handler(logger, failing)(JOB)).toEqual({
      outcome: 'retry',
      code: CHECK_JOURNAL_CODE.STORAGE_UNAVAILABLE,
    });

    expect(lines().filter(({ event }) => event === 'deletion_journal.missing')).toEqual([]);
    expect(missingOf(lines(), [missing])).toEqual([]);
    dead.destroy();
  });
});

describe('the daily enqueue', () => {
  const today = async (): Promise<string> => {
    const [row] = await testDb().prisma.$queryRaw<{ day: string }[]>`
      SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`;
    return row?.day ?? '';
  };
  const checkJobs = () =>
    testDb().prisma.$queryRaw<{ key: string; status: string; payload: unknown }[]>`
      SELECT idempotency_key AS key, status::text AS status, payload FROM jobs
       WHERE type = 'CHECK_DELETION_JOURNAL' ORDER BY idempotency_key`;

  beforeEach(async () => {
    // Other specs of this database run the tick too; their checks are harness rows.
    await fixtureClient().query(`DELETE FROM jobs WHERE type = 'CHECK_DELETION_JOURNAL'`);
  });

  it('creates one job for the UTC day of the database clock, and none again the same day', async () => {
    expect(await enqueueJournalCheck(testDb().prisma)).toBe(1);
    expect(await enqueueJournalCheck(testDb().prisma)).toBe(0);
    expect(await checkJobs()).toEqual([
      { key: `CHECK_DELETION_JOURNAL:${await today()}`, status: 'PENDING', payload: {} },
    ]);
  });

  it('creates the next one once the key of the day is free: a job of another day does not hold it', async () => {
    await enqueueJournalCheck(testDb().prisma);
    await fixtureClient().query(
      `UPDATE jobs SET idempotency_key = 'CHECK_DELETION_JOURNAL:2026-01-01', status = 'SUCCEEDED'
        WHERE type = 'CHECK_DELETION_JOURNAL'`,
    );
    expect(await enqueueJournalCheck(testDb().prisma)).toBe(1);
    expect((await checkJobs()).map(({ key }) => key)).toEqual([
      'CHECK_DELETION_JOURNAL:2026-01-01',
      `CHECK_DELETION_JOURNAL:${await today()}`,
    ]);
  });

  it('is run by every maintenance round, which logs the count only', async () => {
    const { logger, lines } = capture();
    const tick = new MaintenanceTick(testDb().prisma, appGet(AppConfig), {
      ...MAINTENANCE_TICK_DEFAULTS,
      logger,
      delay: () => new Promise<void>(() => undefined),
    });

    await tick.runRound();
    await tick.runRound();

    expect(
      lines()
        .filter(({ event }) => event === 'deletion_journal.enqueued')
        .map(({ jobs }) => jobs),
    ).toEqual([1, 0]);
    expect((await checkJobs()).map(({ key }) => key)).toEqual([
      `CHECK_DELETION_JOURNAL:${await today()}`,
    ]);
  });
});
