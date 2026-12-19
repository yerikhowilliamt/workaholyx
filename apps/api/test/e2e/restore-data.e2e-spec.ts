// The restore tool's data steps (System Design §5.3 steps 4 and 5, §5.4.4 steps 4, 5 and 7), on
// this worker's harness database and the Compose MinIO, with a journal bucket and an attachments
// bucket of the spec's own (support/restore.ts). The restored database is the rows as the test
// leaves them; the objects the tool sees are only those a test stores in the spec's attachments
// bucket. Step 1 of every run revokes every session, so each test starts from a new scene.
import { randomFillSync } from 'node:crypto';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { createUuidV7Generator, uuidv7 } from '../../src/common/ids/uuidv7';
import {
  OperationsStorage,
  StorageService,
  StorageUnavailable,
} from '../../src/common/storage/storage.service';
import {
  deletionCompletionKey,
  deletionIntentKey,
  putDeletionIntent,
} from '../../src/modules/jobs/deletion-journal';
import { EXIT } from '../../src/modules/restore/restore-steps';
import {
  deletionScene,
  preparedCard,
  purgeReadyCard,
  requestDeletion,
  type DeletionScene,
} from '../support/deletion-scene';
import {
  insertAttachment,
  insertCardChange,
  insertCardDeletionRecord,
  insertFinishedCard,
  insertJob,
  insertOperationReceipt,
  insertUploadAttempt,
} from '../support/fixtures';
import {
  expectNoSecretLogged,
  fixtureClient,
  logged,
  logMark,
  setupGovernanceApp,
  testDb,
} from '../support/governance-app';
import {
  databaseNow,
  hideEntry,
  minutesFrom,
  putText,
  removeEntry,
  restoreSnapshot,
  runRestore,
  setupRestoreTool,
  storeFileObjects,
  toolGet,
  unhideEntry,
} from '../support/restore';

jest.setTimeout(60_000);

setupGovernanceApp();
setupRestoreTool();

let scene: DeletionScene;

beforeEach(async () => {
  scene = await deletionScene();
});

const HOUR_MS = 3_600_000;

/** A snapshot that finished ten minutes ago. */
const snapshotTime = async (): Promise<Date> => minutesFrom(await databaseNow(), -10);

/** The fields of the last line of `event` written since `from`, without the logger's own. */
function lastLine(event: string, from: number): Record<string, unknown> {
  const line = logged(event, from).at(-1);
  if (line === undefined) throw new Error(`No ${event} line.`);
  return fieldsOf(line);
}

const fieldsOf = (line: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(line).filter(
      ([field]) => !['level', 'time', 'pid', 'service', 'msg', 'event'].includes(field),
    ),
  );

/** Stores a valid intent entry for `cardId` in the spec's journal bucket; returns its key. */
async function putIntent(cardId: string, requestedByUserId: string): Promise<string> {
  await putDeletionIntent(toolGet(OperationsStorage), CONFIGURED_VALUES.deletionJournal, {
    cardId,
    workspaceId: scene.workspaceId,
    requestedByUserId,
    authorizedAt: new Date(),
    jobId: uuidv7(),
  });
  return deletionIntentKey(cardId);
}

/** The keys under both prefixes of a card in the spec's attachments bucket. */
async function toolObjects(cardId: string): Promise<string[]> {
  const storage = toolGet(StorageService);
  return [
    ...(await storage.list(`attachments/cards/${cardId}/`)),
    ...(await storage.list(`uploads/cards/${cardId}/`)),
  ].sort();
}

async function count(sql: string, id: string): Promise<number> {
  // The statements come from this file, never from a test's input.
  const [row] = await testDb().prisma.$queryRawUnsafe<{ n: number }[]>(sql, id);
  return row?.n ?? -1;
}

/** Every row a purge removes, by kind, for the card. */
async function cardRows(cardId: string): Promise<Record<string, number>> {
  const of = (table: string, column = 'card_id') =>
    count(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1::uuid`, cardId);
  return {
    cards: await of('cards', 'id'),
    comments: await of('comments'),
    attachments: await of('attachments'),
    uploadAttempts: await of('upload_attempts'),
    notifications: await of('notifications'),
    receipts: await count(
      `SELECT count(*)::int AS n FROM operation_receipts WHERE card_id = $1::uuid OR target_id = $1::uuid`,
      cardId,
    ),
    jobs: await count(
      `SELECT count(*)::int AS n FROM jobs WHERE payload ->> 'cardId' = $1`,
      cardId,
    ),
  };
}

async function recordOf(cardId: string): Promise<{ deletedBy: string; workspaceId: string }[]> {
  return testDb().prisma.$queryRaw`
    SELECT deleted_by_user_id AS "deletedBy", workspace_id AS "workspaceId"
      FROM card_deletion_records WHERE card_id = ${cardId}::uuid`;
}

async function positionOf(cardId: string): Promise<number> {
  return count('SELECT column_position AS n FROM cards WHERE id = $1::uuid', cardId);
}

async function boardRevision(boardId: string): Promise<number> {
  return count('SELECT board_revision::int AS n FROM boards WHERE id = $1::uuid', boardId);
}

async function fileOf(id: string): Promise<{ state: string; purgedAt: Date | null }> {
  const [row] = await testDb().prisma.$queryRaw<{ state: string; purgedAt: Date | null }[]>`
    SELECT state::text AS state, purged_at AS "purgedAt" FROM attachments WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No such file.');
  return row;
}

async function journalText(key: string): Promise<string> {
  const { body } = await toolGet(OperationsStorage).get(key);
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

/** A UUIDv7 whose time is `ms`, as the API would have made it then. */
const idAt = (ms: number): string =>
  createUuidV7Generator({ now: () => ms, randomBytes: (target) => randomFillSync(target) })();

describe('step 4: journaled cards are purged again', () => {
  it.each([['no deletion request'], ['a pending deletion request'], ['an authorized purge']])(
    'purges a card with %s, with every row and object, and names the intent requester',
    async (state) => {
      const card =
        state === 'an authorized purge' ? await purgeReadyCard(scene) : await preparedCard(scene);
      if (state === 'a pending deletion request') {
        expect((await requestDeletion(scene, card.cardId)).status).toBe(200);
      }
      if (state !== 'an authorized purge') {
        await insertOperationReceipt(fixtureClient(), { cardId: card.cardId });
        await insertOperationReceipt(fixtureClient(), {
          targetType: 'card',
          targetId: card.cardId,
        });
        await insertJob(fixtureClient(), {
          type: 'CLEAN_UPLOAD_ATTEMPT',
          payload: JSON.stringify({ uploadAttemptId: card.uploadAttemptId, cardId: card.cardId }),
        });
      }
      await storeFileObjects();
      await toolGet(StorageService).put(
        `uploads/cards/${card.cardId}/${card.uploadAttemptId}`,
        Buffer.from('upload\n'),
        'text/plain',
      );
      // The other owner is in the intent, never the person the restored rows name.
      await putIntent(card.cardId, scene.otherOwner.userId);
      expect(await toolObjects(card.cardId)).not.toEqual([]);
      const neighbour = await positionOf(card.otherCardId);
      const revision = await boardRevision(scene.boardId);
      const from = logMark();

      expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);

      expect(await cardRows(card.cardId)).toEqual({
        cards: 0,
        comments: 0,
        attachments: 0,
        uploadAttempts: 0,
        notifications: 0,
        receipts: 0,
        jobs: 0,
      });
      expect(await recordOf(card.cardId)).toEqual([
        { deletedBy: scene.otherOwner.userId, workspaceId: scene.workspaceId },
      ]);
      expect(await toolObjects(card.cardId)).toEqual([]);
      expect(await positionOf(card.otherCardId)).toBe(neighbour - 1);
      expect(await boardRevision(scene.boardId)).toBe(revision + 1);
      expect(JSON.parse(await journalText(deletionCompletionKey(card.cardId)))).toMatchObject({
        cardId: card.cardId,
      });
      expect(lastLine('restore.cards_purged', from)).toEqual({ purged: 1 });
      expect(logged('restore.finished', from)).toHaveLength(1);
    },
  );

  it('changes nothing for a journaled card that is already gone, with or without its record', async () => {
    await storeFileObjects();
    expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);
    const neverRestored = uuidv7();
    const { cardId: recorded } = await insertCardDeletionRecord(fixtureClient(), {
      workspaceId: scene.workspaceId,
      deletedByUserId: scene.owner.userId,
    });
    await putIntent(neverRestored, scene.owner.userId);
    await putIntent(recorded, scene.owner.userId);
    const before = await restoreSnapshot();
    const from = logMark();

    expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);

    expect(await restoreSnapshot()).toEqual(before);
    expect(lastLine('restore.cards_purged', from)).toEqual({ purged: 0 });
    for (const cardId of [neverRestored, recorded]) {
      expect(await toolGet(OperationsStorage).list(`deletion-journal/${cardId}/`)).toEqual([
        deletionIntentKey(cardId),
      ]);
    }
  });

  const VALID = (cardId: string, requestedByUserId: string) => ({
    cardId,
    workspaceId: '00000000-0000-7000-8000-000000000000',
    requestedByUserId,
    authorizedAt: new Date().toISOString(),
    jobId: uuidv7(),
  });

  it.each([
    ['text that is not JSON', 'INVALID_ENTRY', () => '{'],
    ['another card ID', 'INVALID_ENTRY', (_: string, user: string) => VALID(uuidv7(), user)],
    ['a requester that is not an ID', 'INVALID_ENTRY', (card: string) => VALID(card, 'someone')],
    [
      'no job ID',
      'INVALID_ENTRY',
      (card: string, user: string) => ({ ...VALID(card, user), jobId: undefined }),
    ],
    ['a read that fails', 'READ_FAILED', (card: string, user: string) => VALID(card, user)],
  ])(
    'stops with exit 2 before any card is purged on an intent with %s',
    async (kind, reason, body) => {
      // The first card's ID is the lower, so a step that purged while it read would purge it first.
      const first = await preparedCard(scene);
      const second = await preparedCard(scene);
      await storeFileObjects();
      const firstKey = await putIntent(first.cardId, scene.owner.userId);
      const secondKey = deletionIntentKey(second.cardId);
      const content = body(second.cardId, scene.owner.userId);
      await putText(secondKey, typeof content === 'string' ? content : JSON.stringify(content));
      const operations = toolGet(OperationsStorage);
      if (kind === 'a read that fails') {
        const get = operations.get.bind(operations);
        jest
          .spyOn(operations, 'get')
          .mockImplementation((key, ...rest) =>
            key === secondKey
              ? Promise.reject(new StorageUnavailable('FAILED'))
              : get(key, ...rest),
          );
      }
      const objects = await toolObjects(first.cardId);
      const from = logMark();
      try {
        expect(await runRestore(await snapshotTime())).toBe(EXIT.JOURNAL_UNREADABLE);

        expect(lastLine('restore.stopped', from)).toEqual({ code: 'JOURNAL_UNREADABLE', reason });
        for (const { cardId } of [first, second]) {
          expect((await cardRows(cardId)).cards).toBe(1);
          expect(await recordOf(cardId)).toEqual([]);
        }
        expect(await toolObjects(first.cardId)).toEqual(objects);
        expect(logged('restore.cards_purged', from)).toEqual([]);
      } finally {
        jest.restoreAllMocks();
        await removeEntry(firstKey);
        await removeEntry(secondKey);
      }
    },
  );

  it('stops with exit 1 and keeps the card when a listing after the deletes is not empty', async () => {
    const card = await preparedCard(scene);
    await storeFileObjects();
    const key = await putIntent(card.cardId, scene.owner.userId);
    const storage = toolGet(StorageService);
    const list = storage.list.bind(storage);
    const prefix = `attachments/cards/${card.cardId}/`;
    jest
      .spyOn(storage, 'list')
      .mockImplementation(async (asked, ...rest) =>
        asked === prefix ? [`${prefix}${uuidv7()}`] : list(asked, ...rest),
      );
    const from = logMark();
    try {
      expect(await runRestore(await snapshotTime())).toBe(EXIT.FAILED);

      expect(lastLine('restore.stopped', from)).toEqual({
        code: 'OBJECTS_REMAIN',
        cardIds: [card.cardId],
      });
      expect((await cardRows(card.cardId)).cards).toBe(1);
      expect(await recordOf(card.cardId)).toEqual([]);
      expect(logged('restore.finished', from)).toEqual([]);
    } finally {
      jest.restoreAllMocks();
      await removeEntry(key);
    }
  });
});

describe('step 4: an intent hidden, a requester missing, a completion not written', () => {
  it('stops with exit 2 before any purge when the intent of a card still held is behind a delete marker', async () => {
    const card = await preparedCard(scene);
    await storeFileObjects();
    const key = await putIntent(card.cardId, scene.owner.userId);
    await hideEntry(key);
    const objects = await toolObjects(card.cardId);
    const from = logMark();
    try {
      expect(await runRestore(await snapshotTime())).toBe(EXIT.JOURNAL_UNREADABLE);

      expect(lastLine('restore.stopped', from)).toEqual({
        code: 'JOURNAL_UNREADABLE',
        reason: 'DELETED_ENTRY',
      });
      expect((await cardRows(card.cardId)).cards).toBe(1);
      expect(await toolObjects(card.cardId)).toEqual(objects);
      expect(logged('restore.cards_purged', from)).toEqual([]);
    } finally {
      await removeEntry(key);
    }
  });

  it('reads past a hidden intent of a card the database no longer holds, and counts it', async () => {
    await storeFileObjects();
    const key = await putIntent(uuidv7(), scene.owner.userId);
    await hideEntry(key);
    const from = logMark();
    try {
      expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);
      expect(lastLine('restore.journals_read', from)).toMatchObject({ hiddenEntries: 1 });
    } finally {
      await removeEntry(key);
    }
  });

  it('purges no card before it stops on a hidden intent, whatever the order of the cards', async () => {
    // The lower ID is read and purged first: a check made while purging would destroy it.
    const first = await preparedCard(scene);
    const second = await preparedCard(scene);
    await storeFileObjects();
    const firstKey = await putIntent(first.cardId, scene.owner.userId);
    const secondKey = await putIntent(second.cardId, scene.owner.userId);
    await hideEntry(secondKey);
    const objects = await toolObjects(first.cardId);
    try {
      expect(await runRestore(await snapshotTime())).toBe(EXIT.JOURNAL_UNREADABLE);

      for (const { cardId } of [first, second]) {
        expect((await cardRows(cardId)).cards).toBe(1);
        expect(await recordOf(cardId)).toEqual([]);
      }
      expect(await toolObjects(first.cardId)).toEqual(objects);
    } finally {
      await removeEntry(firstKey);
      await removeEntry(secondKey);
    }
  });

  it.each([['the delete marker removed'], ['the intent written again over the marker']])(
    'purges the card on the next run once the operator has %s',
    async (kind) => {
      const card = await preparedCard(scene);
      await storeFileObjects();
      const key = await putIntent(card.cardId, scene.owner.userId);
      const intent = await journalText(key);
      await hideEntry(key);
      try {
        expect(await runRestore(await snapshotTime())).toBe(EXIT.JOURNAL_UNREADABLE);

        await (kind === 'the delete marker removed' ? unhideEntry(key) : putText(key, intent));
        expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);
        expect((await cardRows(card.cardId)).cards).toBe(0);
        expect(await recordOf(card.cardId)).toEqual([
          { deletedBy: scene.owner.userId, workspaceId: scene.workspaceId },
        ]);
      } finally {
        await removeEntry(key);
        await removeEntry(deletionCompletionKey(card.cardId));
      }
    },
  );

  // The record's foreign key refuses a requester the restored users do not hold: the rows stay,
  // the objects are already gone, and every rerun fails the same way until the operator acts.
  it('fails with the rows kept and no completion when the requester is not a restored user, and again on a rerun', async () => {
    const card = await preparedCard(scene);
    await storeFileObjects();
    const key = await putIntent(card.cardId, uuidv7());
    try {
      for (let run = 0; run < 2; run += 1) {
        const from = logMark();
        await expect(runRestore(await snapshotTime())).rejects.toThrow();

        expect((await cardRows(card.cardId)).cards).toBe(1);
        expect(await recordOf(card.cardId)).toEqual([]);
        expect(await toolObjects(card.cardId)).toEqual([]);
        expect(await toolGet(OperationsStorage).list(`deletion-journal/${card.cardId}/`)).toEqual([
          key,
        ]);
        expect(logged('restore.finished', from)).toEqual([]);
      }
    } finally {
      await removeEntry(key);
    }
  });

  it('exits 1 when the completion cannot be written, and a rerun purges nothing more and writes none', async () => {
    const card = await preparedCard(scene);
    await storeFileObjects();
    const key = await putIntent(card.cardId, scene.owner.userId);
    const completion = deletionCompletionKey(card.cardId);
    const operations = toolGet(OperationsStorage);
    const put = operations.put.bind(operations);
    jest
      .spyOn(operations, 'put')
      .mockImplementation((asked, ...rest) =>
        asked === completion
          ? Promise.reject(new StorageUnavailable('FAILED'))
          : put(asked, ...rest),
      );
    const from = logMark();

    expect(await runRestore(await snapshotTime())).toBe(EXIT.FAILED);
    jest.restoreAllMocks();

    expect(lastLine('restore.stopped', from)).toEqual({ code: 'STORAGE_UNAVAILABLE' });
    expect((await cardRows(card.cardId)).cards).toBe(0);
    expect(await recordOf(card.cardId)).toEqual([
      { deletedBy: scene.owner.userId, workspaceId: scene.workspaceId },
    ]);
    expect(await operations.list(`deletion-journal/${card.cardId}/`)).toEqual([key]);

    const rerun = logMark();
    expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);
    expect(lastLine('restore.cards_purged', rerun)).toEqual({ purged: 0 });
    expect(await operations.list(`deletion-journal/${card.cardId}/`)).toEqual([key]);
  });
});

describe('step 5: files against the bucket', () => {
  it('marks a removed file without its object PURGED and leaves the others', async () => {
    const lost = await insertAttachment(fixtureClient(), { state: 'REMOVED', withRemoval: true });
    const kept = await insertAttachment(fixtureClient(), { state: 'REMOVED', withRemoval: true });
    const purged = await insertAttachment(fixtureClient(), {
      state: 'PURGED',
      withRemoval: true,
      purgedAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    const [lostKey] = await testDb().prisma.$queryRaw<{ key: string }[]>`
      SELECT object_key AS key FROM attachments WHERE id = ${lost.attachmentId}::uuid`;
    await storeFileObjects([lostKey?.key ?? '']);
    const from = logMark();

    expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);

    const lostFile = await fileOf(lost.attachmentId);
    expect(lostFile.state).toBe('PURGED');
    expect(lostFile.purgedAt).toBeInstanceOf(Date);
    expect(await fileOf(kept.attachmentId)).toEqual({ state: 'REMOVED', purgedAt: null });
    expect(await fileOf(purged.attachmentId)).toEqual({
      state: 'PURGED',
      purgedAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(lastLine('restore.attachments_verified', from)).toMatchObject({ purged: 1 });
  });

  it('stops with exit 4 naming an active file without its object, and changes nothing more', async () => {
    const active = await insertAttachment(fixtureClient());
    const removed = await insertAttachment(fixtureClient(), {
      state: 'REMOVED',
      withRemoval: true,
    });
    const keys = await testDb().prisma.$queryRaw<{ key: string }[]>`
      SELECT object_key AS key FROM attachments
       WHERE id IN (${active.attachmentId}::uuid, ${removed.attachmentId}::uuid)`;
    await storeFileObjects(keys.map((row) => row.key));
    const orphan = `attachments/cards/${uuidv7()}/${idAt(Date.now() - 48 * HOUR_MS)}`;
    await toolGet(StorageService).put(orphan, Buffer.from('orphan\n'), 'text/plain');
    const [unverified] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${active.cardId}::uuid AND NOT anchor_verified
       ORDER BY sequence LIMIT 1`;
    const from = logMark();
    try {
      expect(await runRestore(await snapshotTime())).toBe(EXIT.ATTACHMENT_MISSING);

      expect(lastLine('restore.stopped', from)).toEqual({
        code: 'ATTACHMENT_MISSING',
        attachmentIds: [active.attachmentId],
      });
      expect(await fileOf(removed.attachmentId)).toEqual({ state: 'REMOVED', purgedAt: null });
      expect(await toolGet(StorageService).list(orphan)).toEqual([orphan]);
      const [anchor] = await testDb().prisma.$queryRaw<{ verified: boolean }[]>`
        SELECT anchor_verified AS verified FROM card_changes WHERE id = ${unverified?.id}::uuid`;
      expect(anchor).toEqual({ verified: false });
      expect(logged('restore.anchors_verified', from)).toEqual([]);
      expect(logged('restore.finished', from)).toEqual([]);
    } finally {
      await storeFileObjects();
      await toolGet(StorageService).delete(orphan);
    }
  });

  it('deletes an object no row names once it is older than 24 hours, and keeps the rest', async () => {
    const now = (await databaseNow()).getTime();
    const old = now - 24 * HOUR_MS - 60_000;
    const young = now - 24 * HOUR_MS + 60_000;
    const ownedFile = await insertAttachment(fixtureClient(), { id: idAt(old) });
    const ownedAttempt = await insertUploadAttempt(fixtureClient(), { id: idAt(old) });
    const ownedUpload = `uploads/cards/${ownedAttempt.cardId}/${ownedAttempt.uploadAttemptId}`;
    const gone = [
      `attachments/cards/${uuidv7()}/${idAt(old)}`,
      `uploads/cards/${uuidv7()}/${idAt(old)}`,
    ];
    const kept = [
      `attachments/cards/${uuidv7()}/${idAt(young)}`,
      `attachments/cards/${uuidv7()}/not-an-identifier`,
      `attachments/cards/${ownedFile.cardId}/${ownedFile.attachmentId}`,
      ownedUpload,
    ];
    await storeFileObjects();
    for (const key of [...gone, ...kept]) {
      await toolGet(StorageService).put(key, Buffer.from('object\n'), 'text/plain');
    }
    const from = logMark();
    try {
      expect(await runRestore(await snapshotTime())).toBe(EXIT.DONE);

      for (const key of gone) expect(await toolGet(StorageService).list(key)).toEqual([]);
      for (const key of kept) expect(await toolGet(StorageService).list(key)).toEqual([key]);
      expect(lastLine('restore.attachments_verified', from)).toEqual({
        purged: 0,
        orphansDeleted: 2,
        orphansKept: 2,
      });
    } finally {
      for (const key of kept.slice(0, 2)) await toolGet(StorageService).delete(key);
    }
  });
});

describe('step 7: the snapshot-time rule', () => {
  it('extends every unverified window to the snapshot plus 168 hours and verifies it, once', async () => {
    const snapshot = await snapshotTime();
    const rule = snapshot.getTime() + 168 * HOUR_MS;
    const { cardId } = await preparedCard(scene);
    const insert = (closesAt: number, anchorVerified: boolean) =>
      insertCardChange(fixtureClient(), {
        cardId,
        changeType: 'DELETION_REQUESTED',
        disputeClosesAt: new Date(closesAt),
        anchorVerified,
      });
    const earlier = await insert(rule - HOUR_MS, false);
    const later = await insert(rule + HOUR_MS, false);
    const verified = await insert(rule - HOUR_MS, true);
    const resolution = await insertFinishedCard(fixtureClient(), {
      boardId: scene.boardId,
      workspaceId: scene.workspaceId,
      userId: scene.owner.userId,
      outcome: 'RESOLUTION',
    });
    await storeFileObjects();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    const rows = await testDb().prisma.$queryRaw<
      { id: string; closesAt: Date | null; verified: boolean }[]
    >`
      SELECT id, dispute_closes_at AS "closesAt", anchor_verified AS verified FROM card_changes
       WHERE id IN (${earlier}::uuid, ${later}::uuid, ${verified}::uuid,
                    ${resolution.outcomeChangeId}::uuid)`;
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(earlier)).toEqual({ id: earlier, closesAt: new Date(rule), verified: true });
    expect(byId.get(later)).toEqual({
      id: later,
      closesAt: new Date(rule + HOUR_MS),
      verified: true,
    });
    expect(byId.get(verified)).toEqual({
      id: verified,
      closesAt: new Date(rule - HOUR_MS),
      verified: true,
    });
    expect(byId.get(resolution.outcomeChangeId)).toMatchObject({ closesAt: null, verified: false });

    const finalizers = await testDb().prisma.$queryRaw<{ changeId: string; runAfter: Date }[]>`
      SELECT payload ->> 'changeId' AS "changeId", run_after AS "runAfter" FROM jobs
       WHERE type = 'FINALIZE_CHANGE_WINDOW'
         AND payload ->> 'changeId' IN (${earlier}, ${later}, ${verified})
       ORDER BY run_after`;
    expect(finalizers).toEqual([
      { changeId: earlier, runAfter: new Date(rule + 1) },
      { changeId: later, runAfter: new Date(rule + HOUR_MS + 1) },
    ]);
  });
});

describe('a second run', () => {
  it('changes nothing more and counts nothing', async () => {
    const card = await preparedCard(scene);
    await storeFileObjects();
    await putIntent(card.cardId, scene.owner.userId);
    const snapshot = await snapshotTime();
    expect(await runRestore(snapshot)).toBe(EXIT.DONE);
    const first = await restoreSnapshot();
    const from = logMark();

    expect(await runRestore(snapshot)).toBe(EXIT.DONE);

    expect(await restoreSnapshot()).toEqual(first);
    expect(lastLine('restore.cards_purged', from)).toEqual({ purged: 0 });
    expect(lastLine('restore.attachments_verified', from)).toMatchObject({
      purged: 0,
      orphansDeleted: 0,
    });
    expect(lastLine('restore.anchors_verified', from)).toEqual({ anchors: 0 });
  });
});

describe('a storage failure', () => {
  it('stops with exit 1 and never reports done', async () => {
    await storeFileObjects();
    const storage = toolGet(StorageService);
    jest.spyOn(storage, 'list').mockRejectedValue(new StorageUnavailable('FAILED'));
    const from = logMark();
    try {
      expect(await runRestore(await snapshotTime())).toBe(EXIT.FAILED);

      expect(lastLine('restore.stopped', from)).toEqual({ code: 'STORAGE_UNAVAILABLE' });
      expect(logged('restore.finished', from)).toEqual([]);
    } finally {
      jest.restoreAllMocks();
    }
  });
});

describe('the log', () => {
  const ALLOWED = new Set([
    'code',
    'reason',
    'attachmentIds',
    'cardIds',
    'purged',
    'orphansDeleted',
    'orphansKept',
    'anchors',
  ]);
  const CODE = /^[A-Z_]+$/;
  const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it('holds the data steps counts, codes and IDs only, and no secret', () => {
    const lines = [
      ...logged('restore.cards_purged'),
      ...logged('restore.attachments_verified'),
      ...logged('restore.anchors_verified'),
      ...logged('restore.stopped'),
    ];
    expect(lines.length).toBeGreaterThan(20);
    for (const line of lines) {
      for (const [field, value] of Object.entries(fieldsOf(line))) {
        expect(ALLOWED.has(field) ? field : `unexpected field ${field}`).toBe(field);
        const values: unknown[] = Array.isArray(value) ? value : [value];
        for (const item of values) {
          expect(
            typeof item === 'number' ||
              (typeof item === 'string' && (CODE.test(item) || ID.test(item))),
          ).toBe(true);
        }
      }
    }
    expectNoSecretLogged();
  });
});
