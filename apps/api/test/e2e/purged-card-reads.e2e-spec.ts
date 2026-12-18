// Reads of a card during and after its purge (FR-33, System Design §5.2, §5.4.2) through HTTP on
// real PostgreSQL and the Compose MinIO. From the purge authorization until the purge commits, the
// card detail, the board summary and the history stay readable with `deletion.state =
// 'PURGE_AUTHORIZED'` ("cleanup in progress"), and a file download answers 409
// CARD_BEING_DELETED to every reader, after the read rule, so an outsider still gets 404. After
// the purge every read of the card answers exactly as an unknown ID would: the same status, code
// and fields, so nobody can tell a purged card from one that never existed. The purge is run by
// its handler on a job claimed by the harness, as in the purge's own specs.
import { boardSummarySchema, successEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { OperationsStorage, StorageService } from '../../src/common/storage/storage.service';
import { createPurgeCardHandler } from '../../src/modules/jobs/purge-card.handler';
import {
  claimPurgeJob,
  dataOf,
  type DeletionScene,
  deletionScene,
  disputeTheRequest,
  purgeReadyCard,
  type PurgeSubject,
  removeJournal,
  requestOf,
} from '../support/deletion-scene';
import { insertNotification } from '../support/fixtures';
import {
  actorIn,
  appGet,
  as,
  expectError,
  fixtureClient,
  setupGovernanceApp,
  testDb,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const summaryEnvelope = successEnvelopeSchema(boardSummarySchema);
const touched: string[] = [];
let scene: DeletionScene;

beforeAll(async () => {
  scene = await deletionScene();
});

afterAll(async () => {
  await removeJournal(touched);
});

async function subject(): Promise<PurgeSubject> {
  const card = await purgeReadyCard(scene);
  touched.push(card.cardId);
  return card;
}

/** Runs the card's purge to its end, as the worker would. */
async function purge(cardId: string): Promise<void> {
  const handler = createPurgeCardHandler({
    prisma: testDb().prisma,
    storage: appGet(StorageService),
    operations: appGet(OperationsStorage),
    journal: CONFIGURED_VALUES.deletionJournal,
  });
  expect(await handler(await claimPurgeJob(cardId))).toEqual({ outcome: 'succeeded' });
}

const download = (token: string, attachmentId: string) =>
  as(token).get(`/attachments/${attachmentId}/content`);

/** The card IDs of every column of the board summary. */
async function summaryCardIds(token: string, boardId: string): Promise<string[]> {
  const response = await as(token).get(`/boards/${boardId}`);
  expect(response.status).toBe(200);
  return summaryEnvelope
    .parse(response.body)
    .data.columns.flatMap(({ cards }) => cards.map(({ id }) => id));
}

/** The summary's card entry, for its `deletion`. */
async function summaryCard(token: string, boardId: string, cardId: string) {
  const response = await as(token).get(`/boards/${boardId}`);
  expect(response.status).toBe(200);
  const cards = summaryEnvelope.parse(response.body).data.columns.flatMap(({ cards: c }) => c);
  return cards.find(({ id }) => id === cardId);
}

/** What a client can see of an answer: the status and the body (the request ID is a header). */
const seen = (response: Response) => ({ status: response.status, body: response.body as unknown });

describe('during the purge', () => {
  it('keeps the detail, the summary and the history readable with the cleanup state', async () => {
    const card = await subject();
    for (const reader of [scene.owner, scene.assignee, scene.organizationOwner]) {
      const detail = await as(reader.token).get(`/cards/${card.cardId}`);
      expect(detail.status).toBe(200);
      expect((dataOf(detail).deletion as { state: string }).state).toBe('PURGE_AUTHORIZED');
      expect((await summaryCard(reader.token, card.boardId, card.cardId))?.deletion?.state).toBe(
        'PURGE_AUTHORIZED',
      );
      expect((await as(reader.token).get(`/cards/${card.cardId}/changes`)).status).toBe(200);
    }
  });

  it('answers a download CARD_BEING_DELETED to every reader, an active and a removed file alike', async () => {
    const card = await subject();
    const readers = [
      scene.owner,
      scene.otherOwner,
      scene.assignee,
      scene.reviewer,
      scene.organizationOwner,
    ];
    for (const reader of readers) {
      for (const attachmentId of [card.attachmentId, card.removedAttachmentId]) {
        expectError(await download(reader.token, attachmentId), 'CARD_BEING_DELETED', 409);
      }
    }
  });

  it('answers an outsider NOT_FOUND, as for an unknown file, so the purge is not learned', async () => {
    const card = await subject();
    const outsider = await actorIn(scene.organizationId, 'none');
    const member = await actorIn(scene.organizationId, 'member');
    for (const caller of [outsider, member]) {
      const answer = seen(await download(caller.token, card.attachmentId));
      expect(answer).toEqual(seen(await download(caller.token, uuidv7())));
      expect(answer.status).toBe(404);
    }
  });

  it('answers a download of a card whose deletion is only pending as before', async () => {
    const s = scene;
    const card = await purgeReadyCard(s);
    touched.push(card.cardId);
    await fixtureClient().query(
      `UPDATE card_deletion_requests SET status = 'PENDING', purge_authorized_at = NULL
        WHERE card_id = $1`,
      [card.cardId],
    );
    const response = await download(s.assignee.token, card.attachmentId);
    expect(response.status).toBe(200);
  });
});

describe('after the purge', () => {
  it('answers every read of the card, its comments, files, history and case exactly as an unknown ID', async () => {
    const card = await subject();
    const { changeId } = await requestOf(card.cardId);
    const unknownCard = uuidv7();
    const reads: [
      string,
      (cardId: string, attachmentId: string, caseId: string) => Promise<Response>,
    ][] = [
      ['detail', (id) => as(scene.owner.token).get(`/cards/${id}`)],
      ['history', (id) => as(scene.owner.token).get(`/cards/${id}/changes`)],
      ['comments', (id) => as(scene.owner.token).get(`/cards/${id}/comments`)],
      ['download', (_id, attachmentId) => download(scene.owner.token, attachmentId)],
      ['removed file', (_id, attachmentId) => download(scene.assignee.token, attachmentId)],
      ['case', (_id, _a, caseId) => as(scene.owner.token).get(`/cases/${caseId}`)],
      ['dispute', (id) => disputeTheRequest(scene, id, changeId)],
    ];
    // Before the purge the same reads answer (the case and the dispute with what they answer today).
    expect((await as(scene.owner.token).get(`/cases/${card.caseId}`)).status).toBe(200);

    await purge(card.cardId);
    for (const [name, read] of reads) {
      const purged = seen(await read(card.cardId, card.attachmentId, card.caseId));
      const unknown = seen(await read(unknownCard, uuidv7(), uuidv7()));
      expect({ name, ...purged }).toEqual({ name, ...unknown });
      expect({ name, status: purged.status }).toEqual({ name, status: 404 });
    }
    const removed = seen(await download(scene.assignee.token, card.removedAttachmentId));
    expect(removed).toEqual(seen(await download(scene.assignee.token, uuidv7())));
  });

  it('no longer lists the card in the board summary, and its notifications are gone', async () => {
    const card = await subject();
    expect(await summaryCardIds(scene.owner.token, card.boardId)).toContain(card.cardId);
    await purge(card.cardId);
    expect(await summaryCardIds(scene.owner.token, card.boardId)).not.toContain(card.cardId);
    expect(await summaryCardIds(scene.owner.token, card.boardId)).toContain(card.otherCardId);
    const { rows } = await fixtureClient().query(
      'SELECT id FROM notifications WHERE card_id = $1 OR id = $2',
      [card.cardId, card.notificationId],
    );
    expect(rows).toEqual([]);
  });

  it('pages the inbox after a notification of the purged card exactly as before the purge', async () => {
    const card = await subject();
    const reader = await workspaceActorIn(
      scene.workspaceId,
      scene.organizationId,
      'workspace owner',
    );
    const older = await insertNotification(fixtureClient(), {
      recipientUserId: reader.userId,
      cardId: card.otherCardId,
    });
    const purged = await insertNotification(fixtureClient(), {
      recipientUserId: reader.userId,
      cardId: card.cardId,
    });
    await fixtureClient().query(
      `UPDATE notifications SET created_at = created_at - interval '1 minute' WHERE id = $1`,
      [older.notificationId],
    );
    const first = await as(reader.token).get('/notifications?limit=1');
    expect((first.body as { data: { id: string }[] }).data.map(({ id }) => id)).toEqual([
      purged.notificationId,
    ]);
    const cursor = `&cursor=${(first.body as { meta: { nextCursor: string } }).meta.nextCursor}`;
    const before = seen(await as(reader.token).get(`/notifications?limit=1${cursor}`));
    expect((before.body as { data: { id: string }[] }).data.map(({ id }) => id)).toEqual([
      older.notificationId,
    ]);

    await purge(card.cardId);
    const after = seen(await as(reader.token).get(`/notifications?limit=1${cursor}`));
    expect(after).toEqual(before);
  });
});
