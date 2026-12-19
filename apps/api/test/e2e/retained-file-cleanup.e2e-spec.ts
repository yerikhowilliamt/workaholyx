// The retained-file cleanup (FR-22, System Design §5.4.3, V-07) on real PostgreSQL and the Compose
// MinIO: a removed file is purged only once its removal change is FINAL, RESOLVED or a
// RESOLUTION_APPLIED change, and its card has no open case. Files are uploaded, removed, disputed
// and decided through the real routes; a window is moved by writing the change row, never by a
// faked clock. A storage failure is injected at the storage adapter, and the race with an
// objection registration is held with the barrier and read from PostgreSQL.
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { AppConfig } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import { StorageService, StorageUnavailable } from '../../src/common/storage/storage.service';
import {
  CLEAN_RETAINED_CODE,
  createCleanRetainedFileHandler,
} from '../../src/modules/jobs/clean-retained-file.handler';
import { createFinalizeChangeWindowHandler } from '../../src/modules/jobs/finalize-change-window.handler';
import {
  type ClaimedJob,
  HANDLER_ERROR,
  JOB_RUNNER_DEFAULTS,
  JobRunner,
  LEASE_EXPIRED,
} from '../../src/modules/jobs/job-runner';
import {
  enqueueUnfinishedPurges,
  MAINTENANCE_TICK_DEFAULTS,
  MaintenanceTick,
} from '../../src/modules/retention/maintenance-tick';
import { waitUntilBlocked } from '../support/barrier';
import {
  claimCase,
  conflictCase,
  expectOk,
  manualDispute,
  post,
  readyToResolve,
  resolveCase,
} from '../support/case-scene';
import {
  bodyFor,
  deletionScene,
  type DeletionScene,
  preparedCard,
  runFinalizer,
} from '../support/deletion-scene';
import { setChangeWindow } from '../support/fixtures';
import {
  appGet,
  as,
  expectRecorded,
  fixtureClient,
  lockWaiterPid,
  recordSecret,
  setupGovernanceApp,
  testDb,
  useBarrier,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const BUCKET = process.env.S3_BUCKET_ATTACHMENTS ?? '';

let s: DeletionScene;
beforeAll(async () => {
  s = await deletionScene();
});

interface Removed {
  readonly cardId: string;
  readonly attachmentId: string;
  readonly removalId: string;
  readonly key: string;
}

/** A card with a file uploaded and finalized through the API, then removed by its assignee. */
async function removedFile(): Promise<Removed> {
  const card = await preparedCard(s);
  expectOk(
    await post(
      s.assignee,
      `/attachments/${card.attachmentId}/remove`,
      await bodyFor(s.assignee, card.cardId),
    ),
  );
  const file = await fileOf(card.attachmentId);
  if (file.removedChangeId === null) throw new Error('The removal names no change.');
  expect(await objectsOf(card.cardId)).toEqual([file.key]);
  return {
    cardId: card.cardId,
    attachmentId: card.attachmentId,
    removalId: file.removedChangeId,
    key: file.key,
  };
}

interface FileRow {
  readonly state: string;
  readonly key: string;
  readonly removedChangeId: string | null;
  readonly purgedAt: Date | null;
  readonly filename: string;
}

async function fileOf(attachmentId: string): Promise<FileRow> {
  const [row] = await testDb().prisma.$queryRaw<FileRow[]>`
    SELECT state::text AS state, object_key AS key, removed_change_id AS "removedChangeId",
           purged_at AS "purgedAt", original_filename AS filename
      FROM attachments WHERE id = ${attachmentId}::uuid`;
  if (row === undefined) throw new Error('No such file.');
  return row;
}

async function objectsOf(cardId: string): Promise<string[]> {
  const listed = await appGet(S3Client).send(
    new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `attachments/cards/${cardId}/` }),
  );
  return (listed.Contents ?? []).map((item) => item.Key ?? '').sort();
}

const cleanupJobs = (cardId: string) =>
  testDb().prisma.$queryRaw<{ key: string; status: string }[]>`
    SELECT idempotency_key AS key, status::text AS status FROM jobs
     WHERE type = 'CLEAN_RETAINED_FILE'::job_type AND payload ->> 'cardId' = ${cardId}
     ORDER BY created_at, id`;

const finalityOf = async (changeId: string): Promise<string> => {
  const [row] = await testDb().prisma.$queryRaw<{ finality: string }[]>`
    SELECT finality::text AS finality FROM card_changes WHERE id = ${changeId}::uuid`;
  return row?.finality ?? '';
};

/** The removal's window closed with a verified anchor, and its finalizer run: FINAL. */
async function settle(file: Removed): Promise<void> {
  await setChangeWindow(fixtureClient(), file.removalId, {
    disputeClosesAt: new Date(Date.now() - 60_000),
    anchorVerified: true,
  });
  expect(await runFinalizer(file.removalId, file.cardId)).toEqual({ outcome: 'succeeded' });
  expect(await finalityOf(file.removalId)).toBe('FINAL');
}

const job = (attachmentId: string, cardId: string): ClaimedJob => ({
  id: uuidv7(),
  type: 'CLEAN_RETAINED_FILE',
  payload: { attachmentId, cardId },
  attempts: 1,
  maxAttempts: 8,
  leaseGeneration: 1n,
});

const handler = (storage: Pick<StorageService, 'delete'> = appGet(StorageService)) =>
  createCleanRetainedFileHandler({ prisma: testDb().prisma, storage });

/** Every log line the drained runners wrote. */
const runnerLines: string[] = [];

/** Runs the finalizer and the cleanup, as the worker registers them, until nothing is due. */
async function drain(
  storage: Pick<StorageService, 'delete'> = appGet(StorageService),
): Promise<void> {
  const logger = new ApiLogger(
    createJsonLogger({ write: (line) => void runnerLines.push(line) }, WORKER_SERVICE),
  );
  const prisma = testDb().prisma;
  const runner = new JobRunner(
    prisma,
    { current: () => 'ready' },
    {
      FINALIZE_CHANGE_WINDOW: createFinalizeChangeWindowHandler({ prisma }),
      CLEAN_RETAINED_FILE: handler(storage),
    },
    { ...JOB_RUNNER_DEFAULTS, logger },
  );
  for (let run = 0; run < 20; run += 1) if ((await runner.runOnce()) === 0) return;
}

/** The file is purged: PURGED with purgedAt, and its object is gone. */
async function expectPurged(file: Removed): Promise<void> {
  expect(await fileOf(file.attachmentId)).toMatchObject({
    state: 'PURGED',
    purgedAt: expect.any(Date) as Date,
  });
  expect(await objectsOf(file.cardId)).toEqual([]);
}

/** The file is kept: still REMOVED, and its object is still there. */
async function expectKept(file: Removed): Promise<void> {
  expect(await fileOf(file.attachmentId)).toMatchObject({ state: 'REMOVED', purgedAt: null });
  expect(await objectsOf(file.cardId)).toEqual([file.key]);
}

/** The case closed by its handler with every objection's saved state preserved. */
async function closeCase(caseId: string): Promise<void> {
  await claimCase(s.owner, caseId);
  const { body } = await readyToResolve(s.owner, caseId);
  expectOk(await resolveCase(s.owner, caseId, body));
}

const failing = { delete: () => Promise.reject(new StorageUnavailable('FAILED')) };

/** A run that decided the purge and then found storage down: PURGED, no purgedAt, object kept. */
async function interruptedPurge(): Promise<Removed> {
  const file = await removedFile();
  await settle(file);
  expect(await handler(failing)(job(file.attachmentId, file.cardId))).toEqual({
    outcome: 'retry',
    code: CLEAN_RETAINED_CODE.STORAGE_UNAVAILABLE,
  });
  expect(await fileOf(file.attachmentId)).toMatchObject({ state: 'PURGED', purgedAt: null });
  expect(await objectsOf(file.cardId)).toEqual([file.key]);
  return file;
}

/** Ends the job with `key` as the runner ends one that used its last attempt; returns its ID. */
async function endDead(key: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    UPDATE jobs SET status = 'DEAD', attempts = max_attempts, completed_at = now(),
                    last_error = ${CLEAN_RETAINED_CODE.STORAGE_UNAVAILABLE}
     WHERE idempotency_key = ${key} RETURNING id`;
  if (row === undefined) throw new Error('No such job.');
  return row.id;
}

/** A tick that runs a round only when the test calls runRound, and whose log lines it keeps. */
function tick(batchSize = MAINTENANCE_TICK_DEFAULTS.batchSize): {
  round: () => Promise<unknown>;
  lines: () => string[];
} {
  const raw: string[] = [];
  const logger = new ApiLogger(
    createJsonLogger({ write: (line) => void raw.push(line) }, WORKER_SERVICE),
  );
  const instance = new MaintenanceTick(testDb().prisma, appGet(AppConfig), {
    ...MAINTENANCE_TICK_DEFAULTS,
    logger,
    batchSize,
    delay: () => new Promise<void>(() => undefined),
  });
  return { round: () => instance.runRound(), lines: () => raw };
}

const createdChangeOf = async (cardId: string): Promise<string> => {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'CREATED'`;
  if (row === undefined) throw new Error('The card has no CREATED change.');
  return row.id;
};

describe('a settled removal on a card with no open case', () => {
  it('purges a file whose removal became FINAL: PURGED, object gone, purgedAt set, no longer offered; a rerun changes nothing', async () => {
    const file = await removedFile();
    await settle(file);
    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`, status: 'PENDING' },
    ]);
    const from = runnerLines.length;

    await drain();

    await expectPurged(file);
    expect(await cleanupJobs(file.cardId)).toMatchObject([{ status: 'SUCCEEDED' }]);
    const page = await as(s.owner.token)
      .get(`/cards/${file.cardId}/changes`)
      .query({ limit: '50' });
    const removal = (
      expectOk(page).body as { data: { id: string; attachment: { state: string } | null }[] }
    ).data.find((change) => change.id === file.removalId);
    expect(removal?.attachment).toMatchObject({ state: 'PURGED' });
    const download = await as(s.owner.token).get(`/attachments/${file.attachmentId}/content`);
    expect(download.status).toBe(404);
    // Text never leaves the database (System Design §7.4): no line names the file.
    const { filename } = await fileOf(file.attachmentId);
    expect(runnerLines.slice(from).filter((line) => line.includes(filename))).toEqual([]);

    const before = await fileOf(file.attachmentId);
    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });
    expect(await fileOf(file.attachmentId)).toEqual(before);
  });

  it('purges a file whose removal a decision preserved (RESOLVED), on the job of the closure', async () => {
    const file = await removedFile();
    const { caseId } = await manualDispute(s.reviewer, file.cardId, file.removalId);
    await closeCase(caseId);
    expect(await finalityOf(file.removalId)).toBe('RESOLVED');
    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${caseId}`, status: 'PENDING' },
    ]);

    await drain();

    await expectPurged(file);
  });

  it('purges a file that a decision removed by a RESOLUTION_APPLIED change, which has no window (System Design §5.4.3, FR-30)', async () => {
    const card = await preparedCard(s);
    const [added] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes
       WHERE card_id = ${card.cardId}::uuid AND change_type = 'ATTACHMENT_ADDED'`;
    const { caseId, objectionId } = await manualDispute(s.reviewer, card.cardId, added?.id ?? '');
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.owner, caseId, body));
    const removed = await fileOf(card.attachmentId);
    const [resolution] = await testDb().prisma.$queryRaw<{ type: string; finality: string }[]>`
      SELECT change_type::text AS type, finality::text AS finality
        FROM card_changes WHERE id = ${removed.removedChangeId}::uuid`;
    expect(resolution).toEqual({ type: 'RESOLUTION_APPLIED', finality: 'NOT_APPLICABLE' });
    const file: Removed = {
      cardId: card.cardId,
      attachmentId: card.attachmentId,
      removalId: removed.removedChangeId ?? '',
      key: removed.key,
    };
    expect(await objectsOf(card.cardId)).toEqual([file.key]);

    await drain();

    await expectPurged(file);
  });
});

describe('a file a matter could still need is kept', () => {
  it.each([
    ['OPEN, its window still running', 'open'],
    ['OPEN, its window past but its anchor unverified', 'unverified'],
  ] as const)('keeps a file whose removal change is %s', async (_name, kind) => {
    const file = await removedFile();
    await setChangeWindow(fixtureClient(), file.removalId, {
      disputeClosesAt: new Date(Date.now() + (kind === 'open' ? 3_600_000 : -60_000)),
      anchorVerified: kind === 'open',
    });
    expect(await finalityOf(file.removalId)).toBe('OPEN');

    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });

    await expectKept(file);
  });

  it('keeps a file whose removal change is UNDER_CASE', async () => {
    const file = await removedFile();
    await manualDispute(s.reviewer, file.cardId, file.removalId);
    expect(await finalityOf(file.removalId)).toBe('UNDER_CASE');

    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });

    await expectKept(file);
  });

  it('keeps a file whose removal change is UNDER_CASE even with no open case (row fixture)', async () => {
    const file = await removedFile();
    await setChangeWindow(fixtureClient(), file.removalId, {
      disputeClosesAt: new Date(Date.now() - 60_000),
      anchorVerified: true,
    });
    await fixtureClient().query(`UPDATE card_changes SET finality = 'UNDER_CASE' WHERE id = $1`, [
      file.removalId,
    ]);
    const cases = await fixtureClient().query('SELECT 1 FROM dispute_cases WHERE card_id = $1', [
      file.cardId,
    ]);
    expect(cases.rowCount).toBe(0);

    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });

    await expectKept(file);
  });

  it('keeps a file made ACTIVE again by a decision, and enqueues nothing for it', async () => {
    const file = await removedFile();
    const { caseId, objectionId } = await manualDispute(s.reviewer, file.cardId, file.removalId);
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.owner, caseId, body));
    expect(await fileOf(file.attachmentId)).toMatchObject({
      state: 'ACTIVE',
      removedChangeId: null,
    });
    expect(await cleanupJobs(file.cardId)).toEqual([]);

    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });

    expect(await fileOf(file.attachmentId)).toMatchObject({ state: 'ACTIVE', purgedAt: null });
    expect(await objectsOf(file.cardId)).toEqual([file.key]);
  });

  it('keeps a settled file while the card has an open case on another change; the closure enqueues its own job, which purges it (System Design §5.4.3)', async () => {
    const file = await removedFile();
    await settle(file);
    const scene = await conflictCase(s, file.cardId);

    await drain();

    await expectKept(file);
    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`, status: 'SUCCEEDED' },
    ]);

    await closeCase(scene.caseId);
    await drain();

    await expectPurged(file);
    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`, status: 'SUCCEEDED' },
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${scene.caseId}`, status: 'SUCCEEDED' },
    ]);
  });
});

describe('V-07: evidence retained beyond normal cleanup', () => {
  it('keeps the file through the job run when an objection lands in the last minute of the removal window, and purges it after the case closes', async () => {
    const file = await removedFile();
    // The window closes in 30 s: the registration falls in its last minute.
    await setChangeWindow(fixtureClient(), file.removalId, {
      disputeClosesAt: new Date(Date.now() + 30_000),
      anchorVerified: true,
    });
    const { caseId } = await manualDispute(s.reviewer, file.cardId, file.removalId);
    await setChangeWindow(fixtureClient(), file.removalId, {
      disputeClosesAt: new Date(Date.now() - 1_000),
    });

    expect(await runFinalizer(file.removalId, file.cardId)).toEqual({ outcome: 'succeeded' });
    expect(await finalityOf(file.removalId)).toBe('UNDER_CASE');
    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });
    await drain();
    await expectKept(file);

    await closeCase(caseId);
    expect(await finalityOf(file.removalId)).toBe('RESOLVED');
    await drain();

    await expectPurged(file);
  });

  it('makes a pending cleanup wait for an objection registration in flight, then find the open case and change nothing; the closure purges', async () => {
    const file = await removedFile();
    await settle(file);
    const created = await createdChangeOf(file.cardId);

    const barrier = useBarrier();
    const held = barrier.checkpoint('dispute before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const registration = as(s.assignee.token)
      .post(`/cards/${file.cardId}/disputes`)
      .send({
        operationId: uuidv7(),
        targetChangeId: created,
        reason: recordSecret(`Reason ${uuidv7()}`),
        expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
      })
      .then((response) => response);
    await held.reached;

    const cleaning = drain();
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    const [waiting] = await testDb().prisma.$queryRaw<{ query: string }[]>`
      SELECT query FROM pg_stat_activity WHERE pid = ${wait.pid}`;
    expect(waiting?.query).toMatch(/FROM "cards"/);
    expect(waiting?.query).toMatch(/FOR SHARE/);
    held.release();

    const { caseId } = expectRecorded(await registration);
    await cleaning;
    await expectKept(file);
    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`, status: 'SUCCEEDED' },
    ]);

    await closeCase(caseId);
    await drain();

    await expectPurged(file);
  });
});

describe('a run interrupted after the decision', () => {
  it('on a storage failure answers retry with the file PURGED, no purgedAt and the object kept; the next run deletes it and sets purgedAt', async () => {
    const file = await removedFile();
    await settle(file);

    expect(await handler(failing)(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'retry',
      code: CLEAN_RETAINED_CODE.STORAGE_UNAVAILABLE,
    });
    expect(await fileOf(file.attachmentId)).toMatchObject({ state: 'PURGED', purgedAt: null });
    expect(await objectsOf(file.cardId)).toEqual([file.key]);

    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });
    await expectPurged(file);
  });

  it('finishes an interrupted purge although a case opened on the card in between', async () => {
    const file = await interruptedPurge();
    await conflictCase(s, file.cardId);

    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });

    await expectPurged(file);
  });

  it('finishes when the object is already gone', async () => {
    const file = await interruptedPurge();
    await appGet(StorageService).delete(file.key);
    expect(await objectsOf(file.cardId)).toEqual([]);

    expect(await handler()(job(file.attachmentId, file.cardId))).toEqual({
      outcome: 'succeeded',
    });

    await expectPurged(file);
  });

  it('retries on an error that is not a storage failure, and the next run purges', async () => {
    const file = await removedFile();
    await settle(file);
    const key = `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`;

    await drain({ delete: () => Promise.reject(new Error('broken')) });

    const [failed] = await testDb().prisma.$queryRaw<{ status: string; lastError: string }[]>`
      SELECT status::text AS status, last_error AS "lastError" FROM jobs
       WHERE idempotency_key = ${key}`;
    expect(failed).toEqual({ status: 'FAILED_RETRYABLE', lastError: HANDLER_ERROR });
    expect(await fileOf(file.attachmentId)).toMatchObject({ state: 'PURGED', purgedAt: null });
    expect(await objectsOf(file.cardId)).toEqual([file.key]);

    await testDb().prisma.$executeRaw`
      UPDATE jobs SET run_after = now() WHERE idempotency_key = ${key}`;
    await drain();

    await expectPurged(file);
  });
});

describe('a cleanup job that died after the purge decision (System Design §5.4.3)', () => {
  it('is replaced by the maintenance tick, and the replacement finishes the purge; the log line holds a count only', async () => {
    const file = await interruptedPurge();
    const first = `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`;
    const dead = await endDead(first);
    const { round, lines } = tick();

    await round();

    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: first, status: 'DEAD' },
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${dead}`, status: 'PENDING' },
    ]);
    const enqueued = lines()
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === 'retained_files.enqueued');
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.jobs as number).toBeGreaterThanOrEqual(1);
    for (const id of [file.attachmentId, file.cardId, file.key, dead])
      expect(lines().join('')).not.toContain(id);

    await drain();
    await expectPurged(file);
  });

  it('gives a dead job one replacement over two rounds, and a replacement that dies gets its own', async () => {
    const file = await interruptedPurge();
    const first = `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`;
    const dead = await endDead(first);
    const second = `CLEAN_RETAINED_FILE:${file.attachmentId}:${dead}`;

    await tick().round();
    await tick().round();
    expect((await cleanupJobs(file.cardId)).map((row) => row.key)).toEqual([first, second]);

    const deadAgain = await endDead(second);
    await tick().round();

    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: first, status: 'DEAD' },
      { key: second, status: 'DEAD' },
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${deadAgain}`, status: 'PENDING' },
    ]);
    await drain();
    await expectPurged(file);
  });

  it('gives no job to a dead job whose file is still REMOVED or already finished, or whose payload names no file, in a round that replaces another', async () => {
    const held = await removedFile();
    await settle(held);
    await endDead(`CLEAN_RETAINED_FILE:${held.attachmentId}:${held.removalId}`);

    const finished = await removedFile();
    await settle(finished);
    await drain();
    await expectPurged(finished);
    await endDead(`CLEAN_RETAINED_FILE:${finished.attachmentId}:${finished.removalId}`);

    const malformedCard = uuidv7();
    await testDb().prisma.$executeRaw`
      INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts,
                        completed_at, last_error)
      VALUES (${uuidv7()}::uuid, 'CLEAN_RETAINED_FILE',
              ${JSON.stringify({ attachmentId: 'file', cardId: malformedCard })}::jsonb, 'DEAD',
              ${`CLEAN_RETAINED_FILE:file:${uuidv7()}`}, now(), 8, now(),
              ${CLEAN_RETAINED_CODE.PAYLOAD_INVALID})`;

    // A file the round must replace a job for, so it reads the dead jobs in the same pass.
    const stuck = await interruptedPurge();
    const stuckDead = await endDead(`CLEAN_RETAINED_FILE:${stuck.attachmentId}:${stuck.removalId}`);

    expect(await tick().round()).not.toBe('failed');

    expect((await cleanupJobs(stuck.cardId)).map((row) => row.key)).toEqual([
      `CLEAN_RETAINED_FILE:${stuck.attachmentId}:${stuck.removalId}`,
      `CLEAN_RETAINED_FILE:${stuck.attachmentId}:${stuckDead}`,
    ]);

    expect((await cleanupJobs(held.cardId)).map((row) => row.status)).toEqual(['DEAD']);
    expect((await cleanupJobs(finished.cardId)).map((row) => row.status)).toEqual(['DEAD']);
    expect(await cleanupJobs(malformedCard)).toHaveLength(1);
    await expectKept(held);
  });
});

describe('which dead jobs the tick replaces', () => {
  it('replaces a job that died of an expired lease, not only of a storage failure', async () => {
    const file = await interruptedPurge();
    const first = `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`;
    // The worker that held the last attempt stopped: its lease ran out with no attempts left.
    await testDb().prisma.$executeRaw`
      UPDATE jobs SET status = 'RUNNING', attempts = max_attempts, lease_owner = 'gone',
                      lease_expires_at = now() - interval '1 second'
       WHERE idempotency_key = ${first}`;
    await drain(failing);
    const [dead] = await testDb().prisma.$queryRaw<{ id: string; lastError: string }[]>`
      SELECT id, last_error AS "lastError" FROM jobs
       WHERE idempotency_key = ${first} AND status = 'DEAD'`;
    if (dead === undefined) throw new Error('The job did not end DEAD.');
    expect(dead.lastError).toBe(LEASE_EXPIRED);

    await tick().round();

    expect(await cleanupJobs(file.cardId)).toEqual([
      { key: first, status: 'DEAD' },
      { key: `CLEAN_RETAINED_FILE:${file.attachmentId}:${dead.id}`, status: 'PENDING' },
    ]);
    await drain();
    await expectPurged(file);
  });

  it.each(['FAILED_RETRYABLE', 'PENDING', 'RUNNING'] as const)(
    'gives no job while the file’s job is %s',
    async (status) => {
      const file = await interruptedPurge();
      const first = `CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`;
      await testDb().prisma.$executeRaw`
        UPDATE jobs SET status = ${status}::job_status, run_after = now() + interval '1 hour',
                        lease_expires_at = CASE WHEN ${status} = 'RUNNING'
                                                THEN now() + interval '1 hour' END
         WHERE idempotency_key = ${first}`;

      await tick().round();

      expect(await cleanupJobs(file.cardId)).toEqual([{ key: first, status }]);
    },
  );

  it('replaces every dead job when there are more files than one batch holds', async () => {
    const files: Removed[] = [];
    for (let n = 0; n < 3; n += 1) {
      const file = await interruptedPurge();
      await endDead(`CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`);
      files.push(file);
    }

    await tick(2).round();

    for (const file of files)
      expect((await cleanupJobs(file.cardId)).map((row) => row.status)).toEqual([
        'DEAD',
        'PENDING',
      ]);
  });

  it('enqueues nothing once shutdown began', async () => {
    const file = await interruptedPurge();
    await endDead(`CLEAN_RETAINED_FILE:${file.attachmentId}:${file.removalId}`);
    const stop = new AbortController();
    stop.abort();

    expect(await enqueueUnfinishedPurges(testDb().prisma, 1_000, stop.signal)).toBe(0);

    expect((await cleanupJobs(file.cardId)).map((row) => row.status)).toEqual(['DEAD']);
  });
});

describe('payloads and missing rows', () => {
  it('succeeds with no effect for a file that no longer exists', async () => {
    expect(await handler()(job(uuidv7(), uuidv7()))).toEqual({ outcome: 'succeeded' });
  });

  it('changes nothing when the payload names another card than the file’s', async () => {
    const file = await removedFile();
    await settle(file);
    const other = await removedFile();

    expect(await handler()(job(file.attachmentId, other.cardId))).toEqual({
      outcome: 'succeeded',
    });

    await expectKept(file);
  });

  it.each([
    ['no card', { attachmentId: uuidv7() }],
    ['no file', { cardId: uuidv7() }],
    ['an extra key', { attachmentId: uuidv7(), cardId: uuidv7(), name: uuidv7() }],
    ['a value that is not a UUID', { attachmentId: 'file', cardId: uuidv7() }],
  ])('ends DEAD for a payload with %s', async (_name, payload) => {
    expect(await handler()({ ...job(uuidv7(), uuidv7()), payload })).toEqual({
      outcome: 'dead',
      code: CLEAN_RETAINED_CODE.PAYLOAD_INVALID,
    });
  });
});
