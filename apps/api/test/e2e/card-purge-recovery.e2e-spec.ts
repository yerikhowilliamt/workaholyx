// Interrupting and resuming the card purge (V-08, System Design §5.4.2): a run that stops after
// step 2, 3, 4 or 5 is followed by a run that finishes, and a stop never leaves a half purge that
// reads as complete. A stop is made at a seam that already exists, with real PostgreSQL and MinIO:
// the storage adapters that the handler is given, and the transaction hooks of the harness, which
// hold the purge's transaction before its COMMIT. A stop is an error that is not a
// StorageUnavailable, which the handler does not answer: the runner would record HANDLER_ERROR and
// run the job again.
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import {
  OperationsStorage,
  StorageService,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import { createPurgeCardHandler } from '../../src/modules/jobs/purge-card.handler';
import {
  cardObjects,
  claimPurgeJob,
  deletionScene,
  journalBody,
  purgeReadyCard,
  removeJournal,
  type DeletionScene,
  type PurgeSubject,
} from '../support/deletion-scene';
import { appGet, setupGovernanceApp, testDb, useTransactionHooks } from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const STOP = new Error('stopped by the test');
const touched: string[] = [];
let scene: DeletionScene;

beforeAll(async () => {
  scene = await deletionScene();
});

afterAll(async () => {
  await removeJournal(touched);
});

type Deps = Parameters<typeof createPurgeCardHandler>[0];

const handler = (overrides: Partial<Deps> = {}) =>
  createPurgeCardHandler({
    prisma: testDb().prisma,
    storage: appGet(StorageService),
    operations: appGet(OperationsStorage),
    journal: CONFIGURED_VALUES.deletionJournal,
    ...overrides,
  });

async function subject(): Promise<PurgeSubject> {
  const card = await purgeReadyCard(scene);
  touched.push(card.cardId);
  return card;
}

interface State {
  readonly card: number;
  readonly receipts: number;
  readonly otherJobs: number;
  readonly records: number;
  readonly revision: number;
  readonly objects: number;
  readonly journal: string[];
}

async function stateOf(card: PurgeSubject): Promise<State> {
  const [row] = await testDb().prisma.$queryRaw<
    { card: number; receipts: number; otherJobs: number; records: number; revision: bigint }[]
  >`
    SELECT (SELECT count(*) FROM cards WHERE id = ${card.cardId}::uuid)::integer AS card,
           (SELECT count(*) FROM operation_receipts
             WHERE card_id = ${card.cardId}::uuid OR target_id = ${card.cardId}::uuid)::integer
             AS receipts,
           (SELECT count(*) FROM jobs WHERE payload ->> 'cardId' = ${card.cardId}
               AND type <> 'PURGE_CARD')::integer AS "otherJobs",
           (SELECT count(*) FROM card_deletion_records
             WHERE card_id = ${card.cardId}::uuid)::integer AS records,
           (SELECT board_revision FROM boards WHERE id = ${card.boardId}::uuid) AS revision`;
  return {
    card: row?.card ?? -1,
    receipts: row?.receipts ?? -1,
    otherJobs: row?.otherJobs ?? -1,
    records: row?.records ?? -1,
    revision: Number(row?.revision),
    objects: (await cardObjects(card.cardId)).length,
    journal: (await appGet(OperationsStorage).list(`deletion-journal/${card.cardId}/`)).sort(),
  };
}

const intent = (card: PurgeSubject) => `deletion-journal/${card.cardId}/intent`;
const completion = (card: PurgeSubject) => `deletion-journal/${card.cardId}/complete`;

describe('a run that stops, then a run that finishes', () => {
  it('after step 2: the intent exists and nothing is destroyed', async () => {
    const card = await subject();
    const before = await stateOf(card);
    const real = appGet(StorageService);
    // The stop is the first listing of step 4: the intent and the drain are behind it.
    const stopping: Deps['storage'] = {
      list: () => Promise.reject(STOP),
      listVersions: (prefix) => real.listVersions(prefix),
      delete: (key) => real.delete(key),
    };

    await expect(handler({ storage: stopping })(await claimPurgeJob(card.cardId))).rejects.toBe(
      STOP,
    );

    expect(await stateOf(card)).toEqual({ ...before, journal: [intent(card)] });

    expect(await handler()(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });
    expect(await stateOf(card)).toEqual({
      card: 0,
      receipts: 0,
      otherJobs: 0,
      records: 1,
      revision: before.revision + 1,
      objects: 0,
      journal: [completion(card), intent(card)],
    });
  });

  it('after step 3: the margin has passed, the first delete stops, and no object is lost', async () => {
    const card = await subject();
    const before = await stateOf(card);
    const real = appGet(StorageService);
    const stopping: Deps['storage'] = {
      list: (prefix) => real.list(prefix),
      listVersions: (prefix) => real.listVersions(prefix),
      delete: () => Promise.reject(STOP),
    };

    await expect(handler({ storage: stopping })(await claimPurgeJob(card.cardId))).rejects.toBe(
      STOP,
    );

    expect(await stateOf(card)).toEqual({ ...before, journal: [intent(card)] });

    expect(await handler()(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });
    expect(await stateOf(card)).toMatchObject({ card: 0, records: 1, objects: 0 });
  });

  it('after step 4: the objects are gone, the card and its record are not, and the run finishes', async () => {
    const card = await subject();
    const before = await stateOf(card);
    // The stop is the purge's own transaction, held after every statement and before COMMIT, so
    // that the whole of step 5 is rolled back.
    let holding = true;
    useTransactionHooks({
      beforeCommit: ({ label }) => {
        if (holding && label === 'job.PURGE_CARD') throw STOP;
      },
    });

    await expect(handler()(await claimPurgeJob(card.cardId))).rejects.toBe(STOP);

    // Step 4 is not undone; step 5 is as if it never ran, and no record says otherwise.
    expect(await stateOf(card)).toEqual({ ...before, objects: 0, journal: [intent(card)] });

    holding = false;
    expect(await handler()(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });
    expect(await stateOf(card)).toEqual({
      card: 0,
      receipts: 0,
      otherJobs: 0,
      records: 1,
      revision: before.revision + 1,
      objects: 0,
      journal: [completion(card), intent(card)],
    });
  });

  it.each([
    ['an error', () => STOP, 'throws'],
    ['a storage failure', () => new StorageUnavailable('FAILED'), 'retries'],
  ] as const)(
    'after step 5, with %s at the completion entry: the next run writes only the completion',
    async (_case, error, answer) => {
      const card = await subject();
      const before = await stateOf(card);
      const real = appGet(OperationsStorage);
      const failing: Deps['operations'] = {
        put: (key, body, type, options) =>
          key.endsWith('/complete') ? Promise.reject(error()) : real.put(key, body, type, options),
      };

      const first = handler({ operations: failing })(await claimPurgeJob(card.cardId));
      if (answer === 'throws') await expect(first).rejects.toBe(STOP);
      else expect(await first).toEqual({ outcome: 'retry', code: 'STORAGE_UNAVAILABLE' });

      // Step 5 committed: the card is gone and its record says when; the completion is missing.
      const [record] = await testDb().prisma.$queryRaw<{ deletedAt: Date }[]>`
        SELECT deleted_at AS "deletedAt" FROM card_deletion_records
         WHERE card_id = ${card.cardId}::uuid`;
      expect(await stateOf(card)).toEqual({
        card: 0,
        receipts: 0,
        otherJobs: 0,
        records: 1,
        revision: before.revision + 1,
        objects: 0,
        journal: [intent(card)],
      });

      // The second run touches neither storage nor the card: a call would fail it.
      const untouchable = () => Promise.reject(new Error('must not be called'));
      const second = handler({
        storage: { list: untouchable, listVersions: untouchable, delete: untouchable },
      });
      expect(await second(await claimPurgeJob(card.cardId))).toEqual({ outcome: 'succeeded' });

      expect(await stateOf(card)).toEqual({
        card: 0,
        receipts: 0,
        otherJobs: 0,
        records: 1,
        revision: before.revision + 1,
        objects: 0,
        journal: [completion(card), intent(card)],
      });
      const [again] = await testDb().prisma.$queryRaw<{ deletedAt: Date }[]>`
        SELECT deleted_at AS "deletedAt" FROM card_deletion_records
         WHERE card_id = ${card.cardId}::uuid`;
      expect(again?.deletedAt).toEqual(record?.deletedAt);
      // The completion the resuming run writes carries the record's time, not the time it ran.
      expect(await journalBody(completion(card))).toEqual({
        cardId: card.cardId,
        completedAt: record?.deletedAt.toISOString(),
      });
    },
  );
});
