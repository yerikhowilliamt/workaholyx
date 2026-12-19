// The card purge (FR-33, System Design §5.4.2 steps 2 to 6, V-07, V-08) on real PostgreSQL and the
// Compose MinIO: the PURGE_CARD handler of a card whose purge was authorized by the finalizer
// removes every row and object of the card, writes the deletion record, and puts the intent and
// completion entries into the operations bucket. A claimed job is made by the harness, a drain
// margin is passed by writing the rows in database time (never a faked clock), a storage failure is
// injected at the adapter, and a stale lease is made by raising the job's generation.
import { AppConfig } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import {
  OperationsStorage,
  StorageService,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import { UPLOAD_DRAIN_MARGIN_SECONDS } from '../../src/modules/jobs/clean-upload-attempt.handler';
import { createPurgeCardHandler, PURGE_CODE } from '../../src/modules/jobs/purge-card.handler';
import {
  enqueueDeadPurges,
  MAINTENANCE_TICK_DEFAULTS,
  MaintenanceTick,
} from '../../src/modules/retention/maintenance-tick';
import {
  claimPurgeJob,
  cardObjects,
  deletionScene,
  journalBody,
  moveAuthorization,
  preparedCard,
  purgeReadyCard,
  removeJournal,
  requestDeletion,
  type DeletionScene,
  type PurgeSubject,
} from '../support/deletion-scene';
import { insertUploadAttempt } from '../support/fixtures';
import {
  appGet,
  fixtureClient,
  setupGovernanceApp,
  testDb,
  useTransactionHooks,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const touched: string[] = [];
let scene: DeletionScene;

beforeAll(async () => {
  scene = await deletionScene();
});

afterAll(async () => {
  await removeJournal(touched);
});

type Deps = Parameters<typeof createPurgeCardHandler>[0];
type Storage = Deps['storage'];

const handler = (overrides: Partial<Deps> = {}) =>
  createPurgeCardHandler({
    prisma: testDb().prisma,
    storage: appGet(StorageService),
    operations: appGet(OperationsStorage),
    journal: CONFIGURED_VALUES.deletionJournal,
    ...overrides,
  });

/** A subject whose journal entries the run removes afterwards. */
async function subject(options: Parameters<typeof purgeReadyCard>[1] = {}): Promise<PurgeSubject> {
  const card = await purgeReadyCard(scene, options);
  touched.push(card.cardId);
  return card;
}

/** The tables that name a card by `card_id`, found in the schema so a new one cannot be missed. */
async function subtreeRows(cardId: string): Promise<Record<string, number>> {
  const tables = await testDb().prisma.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'card_id'
       AND table_name NOT IN ('operation_receipts', 'card_deletion_records')
     ORDER BY table_name`;
  const counts: Record<string, number> = {};
  const [card] = await testDb().prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::integer AS n FROM cards WHERE id = ${cardId}::uuid`;
  counts.cards = card?.n ?? -1;
  for (const { name } of tables) {
    const [row] = await testDb().prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::integer AS n FROM "${name}" WHERE card_id = $1::uuid`,
      cardId,
    );
    counts[name] = row?.n ?? -1;
  }
  return counts;
}

const nonEmpty = (counts: Record<string, number>): string[] =>
  Object.entries(counts)
    .filter(([, n]) => n !== 0)
    .map(([name]) => name);

async function receiptsOf(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::integer AS n FROM operation_receipts
     WHERE card_id = ${cardId}::uuid OR target_id = ${cardId}::uuid`;
  return row?.n ?? -1;
}

async function jobsNaming(cardId: string): Promise<{ id: string; type: string }[]> {
  return testDb().prisma.$queryRaw<{ id: string; type: string }[]>`
    SELECT id, type::text AS type FROM jobs WHERE payload ->> 'cardId' = ${cardId} ORDER BY type`;
}

interface RecordRow {
  readonly workspaceId: string;
  readonly deletedBy: string;
  readonly deletedAt: Date;
}

async function recordsOf(cardId: string): Promise<RecordRow[]> {
  return testDb().prisma.$queryRaw<RecordRow[]>`
    SELECT workspace_id AS "workspaceId", deleted_by_user_id AS "deletedBy",
           deleted_at AS "deletedAt"
      FROM card_deletion_records WHERE card_id = ${cardId}::uuid`;
}

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision);
}

const journalKeys = async (cardId: string): Promise<string[]> =>
  (await appGet(OperationsStorage).list(`deletion-journal/${cardId}/`)).sort();

async function versionsUnder(cardId: string): Promise<string[]> {
  const storage = appGet(StorageService);
  const found = [
    ...(await storage.listVersions(`attachments/cards/${cardId}/`)),
    ...(await storage.listVersions(`uploads/cards/${cardId}/`)),
  ];
  return found.map((version) => version.key).sort();
}

async function todoPositions(boardId: string): Promise<number[]> {
  const rows = await testDb().prisma.$queryRaw<{ position: number }[]>`
    SELECT column_position AS position FROM cards
     WHERE board_id = ${boardId}::uuid AND status = 'TO_DO' ORDER BY column_position`;
  return rows.map((row) => row.position);
}

/** A time of the database in milliseconds, so a run can be bracketed in database time. */
async function databaseNow(): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ ms: number }[]>`
    SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms`;
  return Math.floor(row?.ms ?? 0);
}

describe('the purge of an authorized card', () => {
  it('removes every row, object and reference of the card, writes its record and both journal entries', async () => {
    // The requester is an owner other than the card's creator, so a record or an intent that
    // names the creator instead is told apart.
    const card = await subject({ requester: scene.otherOwner });
    const claimed = await claimPurgeJob(card.cardId);
    const objectsBefore = await cardObjects(card.cardId);
    const revisionBefore = await boardRevision(card.boardId);
    // Before: the card holds something of every kind the purge must remove.
    expect(objectsBefore).toHaveLength(3);
    expect(nonEmpty(await subtreeRows(card.cardId)).sort()).toEqual(
      expect.arrayContaining([
        'attachments',
        'card_changes',
        'cards',
        'comments',
        'dispute_cases',
        'notifications',
        'upload_attempts',
      ]),
    );
    expect(await receiptsOf(card.cardId)).toBeGreaterThanOrEqual(3);
    expect((await jobsNaming(card.cardId)).map((job) => job.type)).toEqual(
      expect.arrayContaining(['CLEAN_UPLOAD_ATTEMPT', 'PURGE_CARD']),
    );
    const [authorized] = await testDb().prisma.$queryRaw<{ at: Date }[]>`
      SELECT purge_authorized_at AS at FROM card_deletion_requests
       WHERE card_id = ${card.cardId}::uuid`;
    const startedAt = await databaseNow();

    expect(await handler()(claimed)).toEqual({ outcome: 'succeeded' });

    const finishedAt = await databaseNow();
    expect(nonEmpty(await subtreeRows(card.cardId))).toEqual([]);
    expect(await receiptsOf(card.cardId)).toBe(0);
    expect(await jobsNaming(card.cardId)).toEqual([{ id: claimed.id, type: 'PURGE_CARD' }]);
    expect(await cardObjects(card.cardId)).toEqual([]);
    expect(await versionsUnder(card.cardId)).toEqual([]);
    // One record with the requester and the actual completion time.
    const [record, ...more] = await recordsOf(card.cardId);
    expect(more).toEqual([]);
    expect(record).toMatchObject({
      workspaceId: card.workspaceId,
      deletedBy: card.requesterUserId,
    });
    expect(card.requesterUserId).toBe(scene.otherOwner.userId);
    expect(card.requesterUserId).not.toBe(scene.owner.userId);
    expect(record?.deletedAt.getTime()).toBeGreaterThanOrEqual(startedAt);
    expect(record?.deletedAt.getTime()).toBeLessThanOrEqual(finishedAt);
    // The journal: the intent as of the authorization, the completion as of the record.
    expect(await journalKeys(card.cardId)).toEqual([
      `deletion-journal/${card.cardId}/complete`,
      `deletion-journal/${card.cardId}/intent`,
    ]);
    expect(await journalBody(`deletion-journal/${card.cardId}/complete`)).toEqual({
      cardId: card.cardId,
      completedAt: record?.deletedAt.toISOString(),
    });
    expect(await journalBody(`deletion-journal/${card.cardId}/intent`)).toEqual({
      cardId: card.cardId,
      workspaceId: card.workspaceId,
      requestedByUserId: card.requesterUserId,
      authorizedAt: authorized?.at.toISOString(),
      jobId: claimed.id,
    });
    // The column is dense again, and the board's revision moved once.
    const positions = await todoPositions(card.boardId);
    expect(positions).toEqual(positions.map((_, index) => index));
    const [neighbour] = await testDb().prisma.$queryRaw<{ position: number }[]>`
      SELECT column_position AS position FROM cards WHERE id = ${card.otherCardId}::uuid`;
    expect(neighbour?.position).toBe(card.neighbourPositionBefore - 1);
    expect(await boardRevision(card.boardId)).toBe(revisionBefore + 1);
    // The job stays RUNNING: the runner records its result after the handler.
    const [job] = await testDb().prisma.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM jobs WHERE id = ${claimed.id}::uuid`;
    expect(job?.status).toBe('RUNNING');
  });

  it('leaves the rows, receipts, jobs and objects of every other card alone', async () => {
    const card = await subject();
    const other = await subject();
    const otherObjects = await cardObjects(other.cardId);
    const otherReceipts = await receiptsOf(other.cardId);
    const otherJobs = await jobsNaming(other.cardId);
    const otherRows = await subtreeRows(other.cardId);

    expect(await handler()(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });

    expect(await subtreeRows(other.cardId)).toEqual(otherRows);
    expect(await receiptsOf(other.cardId)).toBe(otherReceipts);
    expect(await jobsNaming(other.cardId)).toEqual(otherJobs);
    expect(await cardObjects(other.cardId)).toEqual(otherObjects);
    expect(await journalKeys(other.cardId)).toEqual([]);
  });
});

describe('never before the intent', () => {
  it('destroys nothing while the intent cannot be written, and the next run finishes', async () => {
    const card = await subject();
    const claimed = await claimPurgeJob(card.cardId);
    const objectsBefore = await cardObjects(card.cardId);
    const rowsBefore = await subtreeRows(card.cardId);
    const failing = { put: () => Promise.reject(new StorageUnavailable('FAILED')) };

    expect(await handler({ operations: failing })(claimed)).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.STORAGE_UNAVAILABLE,
    });

    expect(await subtreeRows(card.cardId)).toEqual(rowsBefore);
    expect(await cardObjects(card.cardId)).toEqual(objectsBefore);
    expect(await receiptsOf(card.cardId)).toBeGreaterThan(0);
    expect(await recordsOf(card.cardId)).toEqual([]);
    expect(await journalKeys(card.cardId)).toEqual([]);

    expect(await handler()(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });
    expect(nonEmpty(await subtreeRows(card.cardId))).toEqual([]);
  });

  it('has the intent in the operations bucket when the first object is deleted', async () => {
    const card = await subject();
    const real = appGet(StorageService);
    let intentAtFirstDelete: string[] | undefined;
    const watching: Storage = {
      list: (prefix) => real.list(prefix),
      listVersions: (prefix) => real.listVersions(prefix),
      delete: async (key) => {
        intentAtFirstDelete ??= await journalKeys(card.cardId);
        await real.delete(key);
      },
    };

    expect(await handler({ storage: watching })(await claimPurgeJob(card.cardId))).toEqual({
      outcome: 'succeeded',
    });

    expect(intentAtFirstDelete).toEqual([`deletion-journal/${card.cardId}/intent`]);
  });
});

describe('the drain (V-07)', () => {
  const margin = UPLOAD_DRAIN_MARGIN_SECONDS * 1000;

  async function expectedWait(cardId: string): Promise<Date> {
    const [row] = await testDb().prisma.$queryRaw<{ at: Date }[]>`
      SELECT GREATEST(
               (SELECT purge_authorized_at FROM card_deletion_requests
                 WHERE card_id = ${cardId}::uuid AND status = 'PURGE_AUTHORIZED'),
               (SELECT max(expires_at) FROM upload_attempts WHERE card_id = ${cardId}::uuid))
             AS at`;
    return new Date((row?.at.getTime() ?? 0) + margin + 1);
  }

  it('waits for an attempt inside its margin and then deletes the object stored in the meantime', async () => {
    const card = await subject();
    // The authorization is old, but one attempt is still live and ends 2 minutes from now.
    await fixtureClient().query(
      `UPDATE upload_attempts SET expires_at = now() + interval '2 minutes' WHERE id = $1`,
      [card.uploadAttemptId],
    );
    const objectsBefore = await cardObjects(card.cardId);

    const first = await handler()(await claimPurgeJob(card.cardId));

    expect(first).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.NOT_DRAINED,
      runAfter: await expectedWait(card.cardId),
    });
    // The wait is the margin after the attempt's expiry, not after the authorization.
    expect((first as { runAfter: Date }).runAfter.getTime()).toBeGreaterThan(
      (await databaseNow()) + 5 * 60 * 1000,
    );
    // Nothing was destroyed, and the intent was already confirmed (step 2 precedes step 3).
    expect(await cardObjects(card.cardId)).toEqual(objectsBefore);
    expect(await journalKeys(card.cardId)).toEqual([`deletion-journal/${card.cardId}/intent`]);
    expect(await recordsOf(card.cardId)).toEqual([]);

    // The request that was still writing stores its object during the wait; then the margin ends.
    const late = `uploads/cards/${card.cardId}/${uuidv7()}`;
    await appGet(StorageService).put(late, Buffer.from('late\n'), 'text/plain');
    await moveAuthorization(card.cardId, 7);

    expect(await handler()(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });
    expect(await cardObjects(card.cardId)).toEqual([]);
    expect(await versionsUnder(card.cardId)).toEqual([]);
  });

  it('waits the margin after the authorization although no attempt is live, and deletes what a request in flight stored', async () => {
    const card = await subject({ drained: false });
    // Every attempt ended long ago; only the authorization is recent.
    await fixtureClient().query(
      `UPDATE upload_attempts SET expires_at = now() - interval '1 day' WHERE card_id = $1`,
      [card.cardId],
    );
    // A request that passed the upload route's checks just before the authorization stores its
    // object and, only then, its attempt row.
    const lateId = uuidv7();
    await appGet(StorageService).put(
      `uploads/cards/${card.cardId}/${lateId}`,
      Buffer.from('late\n'),
      'text/plain',
    );
    const objectsBefore = await cardObjects(card.cardId);

    const first = await handler()(await claimPurgeJob(card.cardId));

    expect(first).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.NOT_DRAINED,
      runAfter: await expectedWait(card.cardId),
    });
    expect(await cardObjects(card.cardId)).toEqual(objectsBefore);

    await insertUploadAttempt(fixtureClient(), {
      id: lateId,
      cardId: card.cardId,
      actorUserId: scene.assignee.userId,
      status: 'STORED',
      expiresAt: new Date(Date.now() - 60_000),
    });
    await moveAuthorization(card.cardId, 7);

    expect(await handler()(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });
    expect(await cardObjects(card.cardId)).toEqual([]);
    expect(nonEmpty(await subtreeRows(card.cardId))).toEqual([]);
  });
});

describe('the fence of step 5', () => {
  it.each([
    [
      'the job was claimed again',
      (jobId: string) =>
        fixtureClient().query(
          'UPDATE jobs SET lease_generation = lease_generation + 1 WHERE id = $1',
          [jobId],
        ),
    ],
    [
      'the job is no longer running',
      (jobId: string) =>
        fixtureClient().query(
          `UPDATE jobs SET status = 'FAILED_RETRYABLE', lease_owner = NULL,
                  lease_expires_at = NULL WHERE id = $1`,
          [jobId],
        ),
    ],
  ])('commits nothing when %s', async (_case, spoil) => {
    const card = await subject();
    const claimed = await claimPurgeJob(card.cardId);
    const rowsBefore = await subtreeRows(card.cardId);
    const revisionBefore = await boardRevision(card.boardId);
    const receiptsBefore = await receiptsOf(card.cardId);
    const jobsBefore = await jobsNaming(card.cardId);
    await spoil(claimed.id);

    expect(await handler()(claimed)).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.LEASE_LOST,
    });

    expect(await subtreeRows(card.cardId)).toEqual(rowsBefore);
    expect(await receiptsOf(card.cardId)).toBe(receiptsBefore);
    expect(await jobsNaming(card.cardId)).toEqual(jobsBefore);
    expect(await recordsOf(card.cardId)).toEqual([]);
    expect(await boardRevision(card.boardId)).toBe(revisionBefore);
    expect(await journalKeys(card.cardId)).toEqual([`deletion-journal/${card.cardId}/intent`]);
  });
});

describe('the fence of step 5 is read under the lock of the job row', () => {
  it('commits nothing when the job is claimed again after the run locked the card', async () => {
    const card = await subject();
    const claimed = await claimPurgeJob(card.cardId);
    const rowsBefore = await subtreeRows(card.cardId);
    // The claim lands between the card's lock and the job row's lock, where only a fence read
    // inside the transaction sees it.
    useTransactionHooks({
      afterLock: async ({ label, table }) => {
        if (label === 'job.PURGE_CARD' && table === 'cards') await claimPurgeJob(card.cardId);
      },
    });

    expect(await handler()(claimed)).toEqual({ outcome: 'retry', code: PURGE_CODE.LEASE_LOST });

    expect(await subtreeRows(card.cardId)).toEqual(rowsBefore);
    expect(await recordsOf(card.cardId)).toEqual([]);
  });

  it('keeps the job row locked while step 5 is open, so the runner cannot claim it', async () => {
    const card = await subject();
    const claimed = await claimPurgeJob(card.cardId);
    // The claim of the runner is a FOR UPDATE SKIP LOCKED read of the due jobs.
    let claimable: number | undefined;
    useTransactionHooks({
      beforeCommit: async ({ label }) => {
        if (label !== 'job.PURGE_CARD') return;
        const { rows } = await fixtureClient().query(
          'SELECT id FROM jobs WHERE id = $1 FOR UPDATE SKIP LOCKED',
          [claimed.id],
        );
        claimable = rows.length;
      },
    });

    expect(await handler()(claimed)).toEqual({ outcome: 'succeeded' });

    expect(claimable).toBe(0);
  });
});

describe('the emptiness check of step 4', () => {
  const ghost = (prefix: string) => `${prefix}ghost`;

  it('retries when a listing after the deletes still shows an object, and writes no record', async () => {
    const card = await subject();
    const real = appGet(StorageService);
    const lists = new Map<string, number>();
    const resurrecting: Storage = {
      delete: (key) => real.delete(key),
      listVersions: (prefix) => real.listVersions(prefix),
      list: async (prefix) => {
        const call = (lists.get(prefix) ?? 0) + 1;
        lists.set(prefix, call);
        const keys = await real.list(prefix);
        // The first listing finds the card's objects; the verification finds one put back.
        return call > 1 ? [...keys, ghost(prefix)] : keys;
      },
    };

    expect(await handler({ storage: resurrecting })(await claimPurgeJob(card.cardId))).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.OBJECTS_REMAIN,
    });

    expect(await recordsOf(card.cardId)).toEqual([]);
    expect(await subtreeRows(card.cardId)).toMatchObject({ cards: 1 });
    expect(await journalKeys(card.cardId)).toEqual([`deletion-journal/${card.cardId}/intent`]);
  });

  it('retries when the listing of versions still shows one, although the plain listing is empty', async () => {
    const card = await subject();
    const real = appGet(StorageService);
    const kept: Storage = {
      delete: (key) => real.delete(key),
      list: (prefix) => real.list(prefix),
      listVersions: (prefix) =>
        Promise.resolve([{ key: ghost(prefix), versionId: 'v1', isDeleteMarker: true }]),
    };

    expect(await handler({ storage: kept })(await claimPurgeJob(card.cardId))).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.OBJECTS_REMAIN,
    });

    expect(await recordsOf(card.cardId)).toEqual([]);
    expect(await subtreeRows(card.cardId)).toMatchObject({ cards: 1 });
  });

  it('retries when only the uploads prefix shows an object after the deletes', async () => {
    const card = await subject();
    const real = appGet(StorageService);
    const lists = new Map<string, number>();
    const onlyUploads: Storage = {
      delete: (key) => real.delete(key),
      listVersions: (prefix) => real.listVersions(prefix),
      list: async (prefix) => {
        const call = (lists.get(prefix) ?? 0) + 1;
        lists.set(prefix, call);
        const keys = await real.list(prefix);
        return call > 1 && prefix.startsWith('uploads/') ? [...keys, ghost(prefix)] : keys;
      },
    };

    expect(await handler({ storage: onlyUploads })(await claimPurgeJob(card.cardId))).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.OBJECTS_REMAIN,
    });

    expect(await recordsOf(card.cardId)).toEqual([]);
    expect(await subtreeRows(card.cardId)).toMatchObject({ cards: 1 });
  });

  it('retries when only the uploads prefix still lists a version', async () => {
    const card = await subject();
    const real = appGet(StorageService);
    const onlyUploads: Storage = {
      delete: (key) => real.delete(key),
      list: (prefix) => real.list(prefix),
      listVersions: (prefix) =>
        prefix.startsWith('uploads/')
          ? Promise.resolve([{ key: ghost(prefix), versionId: 'v1', isDeleteMarker: false }])
          : real.listVersions(prefix),
    };

    expect(await handler({ storage: onlyUploads })(await claimPurgeJob(card.cardId))).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.OBJECTS_REMAIN,
    });

    expect(await recordsOf(card.cardId)).toEqual([]);
    expect(await subtreeRows(card.cardId)).toMatchObject({ cards: 1 });
  });

  it('retries on a storage failure during the deletes with the card and its record untouched', async () => {
    const card = await subject();
    const real = appGet(StorageService);
    const failing: Storage = {
      list: (prefix) => real.list(prefix),
      listVersions: (prefix) => real.listVersions(prefix),
      delete: () => Promise.reject(new StorageUnavailable('FAILED')),
    };

    expect(await handler({ storage: failing })(await claimPurgeJob(card.cardId))).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.STORAGE_UNAVAILABLE,
    });

    expect(await recordsOf(card.cardId)).toEqual([]);
    expect(await subtreeRows(card.cardId)).toMatchObject({ cards: 1 });
  });
});

describe('a card that may not be purged', () => {
  it('ends a job dead for a card whose deletion is only pending, and touches nothing', async () => {
    const card = await preparedCard(scene);
    touched.push(card.cardId);
    expect((await requestDeletion(scene, card.cardId)).status).toBe(200);
    const objectsBefore = await cardObjects(card.cardId);
    const rowsBefore = await subtreeRows(card.cardId);

    expect(
      await handler()({
        id: uuidv7(),
        type: 'PURGE_CARD',
        payload: { cardId: card.cardId },
        attempts: 1,
        maxAttempts: 8,
        leaseGeneration: 1n,
      }),
    ).toEqual({ outcome: 'dead', code: PURGE_CODE.NOT_AUTHORIZED });

    expect(await cardObjects(card.cardId)).toEqual(objectsBefore);
    expect(await subtreeRows(card.cardId)).toEqual(rowsBefore);
    expect(await journalKeys(card.cardId)).toEqual([]);
  });

  it('ends a job dead when the request is still pending, although a time is set in purge_authorized_at', async () => {
    // Not a state the application writes: the schema has no rule tying the two together, so the
    // handler must look at the status itself before it destroys anything.
    const card = await preparedCard(scene);
    touched.push(card.cardId);
    expect((await requestDeletion(scene, card.cardId)).status).toBe(200);
    await fixtureClient().query(
      `UPDATE card_deletion_requests
          SET purge_authorized_at = now() - interval '1 day' WHERE card_id = $1`,
      [card.cardId],
    );
    await moveAuthorization(card.cardId, 7);
    const objectsBefore = await cardObjects(card.cardId);

    expect(
      await handler()({
        id: uuidv7(),
        type: 'PURGE_CARD',
        payload: { cardId: card.cardId },
        attempts: 1,
        maxAttempts: 8,
        leaseGeneration: 1n,
      }),
    ).toEqual({ outcome: 'dead', code: PURGE_CODE.NOT_AUTHORIZED });

    expect(await cardObjects(card.cardId)).toEqual(objectsBefore);
    expect(await journalKeys(card.cardId)).toEqual([]);
    expect(await recordsOf(card.cardId)).toEqual([]);
  });

  it('ends a job dead for a card that has no deletion request at all', async () => {
    const card = await preparedCard(scene);
    touched.push(card.cardId);
    const objectsBefore = await cardObjects(card.cardId);

    expect(
      await handler()({
        id: uuidv7(),
        type: 'PURGE_CARD',
        payload: { cardId: card.cardId },
        attempts: 1,
        maxAttempts: 8,
        leaseGeneration: 1n,
      }),
    ).toEqual({ outcome: 'dead', code: PURGE_CODE.NOT_AUTHORIZED });

    expect(await cardObjects(card.cardId)).toEqual(objectsBefore);
    expect(await journalKeys(card.cardId)).toEqual([]);
  });

  it('ends a job dead for a card that never existed', async () => {
    expect(
      await handler()({
        id: uuidv7(),
        type: 'PURGE_CARD',
        payload: { cardId: uuidv7() },
        attempts: 1,
        maxAttempts: 8,
        leaseGeneration: 1n,
      }),
    ).toEqual({ outcome: 'dead', code: PURGE_CODE.CARD_NOT_FOUND });
  });

  it.each([
    ['no card', {}],
    ['an extra key', { cardId: uuidv7(), name: uuidv7() }],
    ['a value that is not a UUID', { cardId: 'x' }],
    ['no object', null],
  ])('ends a job with %s in its payload as dead', async (_case, payload) => {
    expect(
      await handler()({
        id: uuidv7(),
        type: 'PURGE_CARD',
        payload,
        attempts: 1,
        maxAttempts: 8,
        leaseGeneration: 1n,
      }),
    ).toEqual({ outcome: 'dead', code: PURGE_CODE.PAYLOAD_INVALID });
  });
});

interface PurgeJobRow {
  readonly key: string;
  readonly status: string;
}

async function purgeJobsOf(cardId: string): Promise<PurgeJobRow[]> {
  return testDb().prisma.$queryRaw<PurgeJobRow[]>`
    SELECT idempotency_key AS key, status::text AS status FROM jobs
     WHERE type = 'PURGE_CARD' AND payload ->> 'cardId' = ${cardId} ORDER BY idempotency_key`;
}

/** Ends the job with `key` as the runner ends one that used its last attempt; returns its ID. */
async function endDead(key: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    UPDATE jobs SET status = 'DEAD', attempts = max_attempts, completed_at = now(),
                    last_error = ${PURGE_CODE.STORAGE_UNAVAILABLE}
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

const keyOf = (cardId: string) => `PURGE_CARD:${cardId}`;

describe('a purge job that died (System Design §5.4.2)', () => {
  it('is replaced by the maintenance tick, and the replacement finishes the purge; the log line holds a count only', async () => {
    const card = await subject();
    const dead = await endDead(keyOf(card.cardId));
    const replacement = `${keyOf(card.cardId)}:after:${dead}`;
    const { round, lines } = tick();

    await round();

    expect(await purgeJobsOf(card.cardId)).toEqual([
      { key: keyOf(card.cardId), status: 'DEAD' },
      { key: replacement, status: 'PENDING' },
    ]);
    const enqueued = lines()
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === 'card_purges.enqueued');
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.jobs as number).toBeGreaterThanOrEqual(1);
    for (const id of [card.cardId, dead]) expect(lines().join('')).not.toContain(id);

    expect(await handler()(await claimPurgeJob(card.cardId, replacement))).toEqual({
      outcome: 'succeeded',
    });
    expect(nonEmpty(await subtreeRows(card.cardId))).toEqual([]);
    expect(await recordsOf(card.cardId)).toHaveLength(1);
    expect(await journalKeys(card.cardId)).toEqual([
      `deletion-journal/${card.cardId}/complete`,
      `deletion-journal/${card.cardId}/intent`,
    ]);
  });

  it('gets one replacement over two rounds, and a replacement that dies gets its own', async () => {
    const card = await subject();
    const first = keyOf(card.cardId);
    const dead = await endDead(first);
    const second = `${first}:after:${dead}`;

    await tick().round();
    await tick().round();
    expect((await purgeJobsOf(card.cardId)).map((row) => row.key)).toEqual([first, second]);

    const deadAgain = await endDead(second);
    await tick().round();

    expect(await purgeJobsOf(card.cardId)).toEqual([
      { key: first, status: 'DEAD' },
      { key: second, status: 'DEAD' },
      { key: `${first}:after:${deadAgain}`, status: 'PENDING' },
    ]);
  });

  it('is replaced for a card whose database purge committed and whose completion entry is missing', async () => {
    const card = await subject();
    const real = appGet(OperationsStorage);
    const failing: Deps['operations'] = {
      put: (key, body, type, options) =>
        key.endsWith('/complete')
          ? Promise.reject(new StorageUnavailable('FAILED'))
          : real.put(key, body, type, options),
    };
    expect(await handler({ operations: failing })(await claimPurgeJob(card.cardId))).toEqual({
      outcome: 'retry',
      code: PURGE_CODE.STORAGE_UNAVAILABLE,
    });
    expect(await recordsOf(card.cardId)).toHaveLength(1);
    const dead = await endDead(keyOf(card.cardId));
    const replacement = `${keyOf(card.cardId)}:after:${dead}`;

    await tick().round();

    expect((await purgeJobsOf(card.cardId)).map((row) => row.key)).toEqual([
      keyOf(card.cardId),
      replacement,
    ]);
    const claimed = await claimPurgeJob(card.cardId, replacement);
    // The stored payload of the replacement is the one the handler accepts.
    expect(claimed.payload).toEqual({ cardId: card.cardId });
    expect(await handler()(claimed)).toEqual({ outcome: 'succeeded' });
    expect(await journalKeys(card.cardId)).toEqual([
      `deletion-journal/${card.cardId}/complete`,
      `deletion-journal/${card.cardId}/intent`,
    ]);
    // The dead job is gone once the completion is confirmed, so no round replaces it again.
    expect(await purgeJobsOf(card.cardId)).toEqual([{ key: replacement, status: 'RUNNING' }]);
  });

  it('is not replaced again after retention removed the finished replacement', async () => {
    const card = await subject();
    const real = appGet(OperationsStorage);
    const failing: Deps['operations'] = {
      put: (key, body, type, options) =>
        key.endsWith('/complete')
          ? Promise.reject(new StorageUnavailable('FAILED'))
          : real.put(key, body, type, options),
    };
    // Step 5 commits, the completion entry cannot be written, and the job dies.
    expect((await handler({ operations: failing })(await claimPurgeJob(card.cardId))).outcome).toBe(
      'retry',
    );
    const dead = await endDead(keyOf(card.cardId));
    const replacement = `${keyOf(card.cardId)}:after:${dead}`;
    await tick().round();
    expect(await handler()(await claimPurgeJob(card.cardId, replacement))).toEqual({
      outcome: 'succeeded',
    });
    // The runner records the success; a week later retention deletes the finished job.
    await testDb().prisma.$executeRaw`
      UPDATE jobs SET status = 'SUCCEEDED', lease_owner = NULL, lease_expires_at = NULL,
                      completed_at = now() - interval '30 days'
       WHERE idempotency_key = ${replacement}`;

    await tick().round();
    await tick().round();

    expect(await purgeJobsOf(card.cardId)).toEqual([]);
  });

  it('gets no job for a dead job of another type that names the card', async () => {
    const card = await subject();
    await testDb().prisma.$executeRaw`
      UPDATE jobs SET status = 'DEAD', attempts = max_attempts, completed_at = now(),
                      last_error = 'STORAGE_UNAVAILABLE'
       WHERE id = ${card.otherJobId}::uuid AND type = 'CLEAN_UPLOAD_ATTEMPT'`;

    await tick().round();

    expect(await purgeJobsOf(card.cardId)).toEqual([
      { key: keyOf(card.cardId), status: 'PENDING' },
    ]);
  });

  it.each(['FAILED_RETRYABLE', 'PENDING', 'RUNNING'] as const)(
    'gets no job while the card’s job is %s',
    async (status) => {
      const card = await subject();
      await testDb().prisma.$executeRaw`
        UPDATE jobs SET status = ${status}::job_status, run_after = now() + interval '1 hour',
                        lease_expires_at = CASE WHEN ${status} = 'RUNNING'
                                                THEN now() + interval '1 hour' END
         WHERE idempotency_key = ${keyOf(card.cardId)}`;

      await tick().round();

      expect(await purgeJobsOf(card.cardId)).toEqual([{ key: keyOf(card.cardId), status }]);
    },
  );

  it('gets no job when the card was never authorized, never existed or the payload names none, in a round that replaces another', async () => {
    const insertDead = (cardId: string, payload: Record<string, string>) =>
      testDb().prisma.$executeRaw`
        INSERT INTO jobs (id, type, payload, status, idempotency_key, run_after, max_attempts,
                          completed_at, last_error)
        VALUES (${uuidv7()}::uuid, 'PURGE_CARD', ${JSON.stringify(payload)}::jsonb, 'DEAD',
                ${keyOf(cardId)}, now(), 8, now(), ${PURGE_CODE.NOT_AUTHORIZED})`;
    const pending = await preparedCard(scene);
    touched.push(pending.cardId);
    expect((await requestDeletion(scene, pending.cardId)).status).toBe(200);
    await insertDead(pending.cardId, { cardId: pending.cardId });
    const missing = uuidv7();
    await insertDead(missing, { cardId: missing });
    await insertDead(uuidv7(), { cardId: 'x' });
    // A card the round must replace a job for, so it reads the dead jobs in the same pass.
    const stuck = await subject();
    const stuckDead = await endDead(keyOf(stuck.cardId));

    expect(await tick().round()).not.toBe('failed');

    expect((await purgeJobsOf(stuck.cardId)).map((row) => row.key)).toEqual([
      keyOf(stuck.cardId),
      `${keyOf(stuck.cardId)}:after:${stuckDead}`,
    ]);
    expect((await purgeJobsOf(pending.cardId)).map((row) => row.status)).toEqual(['DEAD']);
    expect((await purgeJobsOf(missing)).map((row) => row.status)).toEqual(['DEAD']);
    expect(
      await testDb().prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::integer AS n FROM jobs
         WHERE type = 'PURGE_CARD' AND payload ->> 'cardId' = 'x'`,
    ).toEqual([{ n: 1 }]);
  });

  it('replaces every dead job when there are more cards than one batch holds', async () => {
    const cards: PurgeSubject[] = [];
    for (let n = 0; n < 3; n += 1) {
      const card = await subject();
      await endDead(keyOf(card.cardId));
      cards.push(card);
    }

    await tick(2).round();

    for (const card of cards)
      expect((await purgeJobsOf(card.cardId)).map((row) => row.status)).toEqual([
        'DEAD',
        'PENDING',
      ]);
  });

  it('enqueues nothing once shutdown began', async () => {
    const card = await subject();
    await endDead(keyOf(card.cardId));
    const stop = new AbortController();
    stop.abort();

    expect(await enqueueDeadPurges(testDb().prisma, 1_000, stop.signal)).toBe(0);

    expect((await purgeJobsOf(card.cardId)).map((row) => row.status)).toEqual(['DEAD']);
  });
});
