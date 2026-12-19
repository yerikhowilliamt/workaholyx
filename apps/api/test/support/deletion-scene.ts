// The scene of the deletion request specs (FR-33, System Design §5.2, §5.4.2 step 1): an active
// workspace with two owners, an assignee and a reviewer, and a card that was never started with
// every piece the held and the refused commands need (a comment, an active file, an upload attempt
// that is still unused, a second card in its column).
//
//   const s = await deletionScene();
//   const card = await preparedCard(s);
//   await requestDeletion(s, card);
//   await authorizePurge(card);                       // the window closed, the finalizer ran
//   const response = await COMMANDS.start(s, card);   // 409 CARD_BEING_DELETED
//
// A card that holds one of everything a purge removes, ready for the PURGE_CARD handler:
//
//   const subject = await purgeReadyCard(s);
//   const claimed = await claimPurgeJob(subject.cardId);   // RUNNING, the lease of this run
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { OperationsStorage, StorageService } from '../../src/common/storage/storage.service';
import { createFinalizeChangeWindowHandler } from '../../src/modules/jobs/finalize-change-window.handler';
import type { ClaimedJob } from '../../src/modules/jobs/job-runner';
import {
  cardContextRef,
  commentContextRef,
  insertAttachment,
  insertBoard,
  insertDisputeCase,
  insertJob,
  insertNotification,
  insertOperationReceipt,
  setChangeWindow,
} from './fixtures';
import {
  appGet,
  as,
  fixtureClient,
  ownedWorkspace,
  recordSecret,
  testDb,
  uniqueBoardName,
  type WorkspaceActor,
  workspaceActorIn,
} from './governance-app';

export interface DeletionScene {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly otherOwner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
  /** The Organization Owner, who has no workspace episode. */
  readonly organizationOwner: { readonly token: string; readonly userId: string };
}

const makeEligible = (actor: WorkspaceActor) =>
  fixtureClient().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

/** An active workspace with review required, two owners, an assignee, a reviewer and a board. */
export async function deletionScene(): Promise<DeletionScene> {
  const { organizationId, workspaceId, owner, organizationOwner } = await ownedWorkspace();
  await makeEligible(owner);
  const otherOwner = await workspaceActorIn(workspaceId, organizationId, 'workspace owner');
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return {
    organizationId,
    workspaceId,
    boardId,
    owner,
    otherOwner,
    assignee,
    reviewer,
    organizationOwner,
  };
}

export const dataOf = (response: Response): Record<string, unknown> =>
  (response.body as { data: Record<string, unknown> }).data;

export const codeOf = (response: Response): string => (response.body as { code: string }).code;

/** A card of the scene that was never started, with the pieces of `PreparedCard`. */
export interface PreparedCard {
  readonly cardId: string;
  /** The card after it in its column: the move command puts the card behind it. */
  readonly otherCardId: string;
  readonly commentId: string;
  readonly attachmentId: string;
  /** An upload attempt issued and not used, for the finalization. */
  readonly uploadAttemptId: string;
}

export const versionOf = async (cardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ version: number }[]>`
    SELECT version::integer AS version FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row.version;
};

const boardRevisionOf = async (boardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision);
};

export const boardRevisionOfCard = async (cardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ boardId: string }[]>`
    SELECT board_id AS "boardId" FROM cards WHERE id = ${cardId}::uuid`;
  return boardRevisionOf(row?.boardId ?? '');
};

async function newCard(s: DeletionScene): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: s.assignee.userId,
      reviewerUserId: s.reviewer.userId,
    });
  expect(response.status).toBe(200);
  return dataOf(response).cardId as string;
}

const upload = async (s: DeletionScene, cardId: string): Promise<string> => {
  const response = await as(s.assignee.token)
    .post(`/cards/${cardId}/upload-attempts`)
    .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
    .set('Content-Type', 'application/octet-stream')
    .send(Buffer.from('Deletion scene notes\n'));
  expect(response.status).toBe(200);
  return dataOf(response).uploadAttemptId as string;
};

/** The body of a command based on the card's current version, with its context token. */
export async function bodyFor(
  actor: { readonly userId: string },
  cardId: string,
  fields: Record<string, unknown> = {},
  version?: number,
): Promise<Record<string, unknown>> {
  const expectedVersion = version ?? (await versionOf(cardId));
  return {
    operationId: uuidv7(),
    expectedVersion,
    contextRef: await cardContextRef(fixtureClient(), actor.userId, cardId, {
      version: expectedVersion,
    }),
    ...fields,
  };
}

/** A card, never started, with a comment, an active file, an unused upload attempt and a neighbour. */
export async function preparedCard(s: DeletionScene): Promise<PreparedCard> {
  const cardId = await newCard(s);
  const otherCardId = await newCard(s);
  const commented = await as(s.assignee.token)
    .post(`/cards/${cardId}/comments`)
    .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
  expect(commented.status).toBe(200);
  const attachmentId = await upload(s, cardId);
  const finalized = await as(s.assignee.token)
    .post(`/cards/${cardId}/attachments`)
    .send(await bodyFor(s.assignee, cardId, { uploadAttemptId: attachmentId }));
  expect(finalized.status).toBe(200);
  return {
    cardId,
    otherCardId,
    commentId: dataOf(commented).commentId as string,
    attachmentId,
    uploadAttemptId: await upload(s, cardId),
  };
}

/** The owner's request for the card's deletion, at its current version. */
export async function requestDeletion(
  s: DeletionScene,
  cardId: string,
  actor: { readonly token: string; readonly userId: string } = s.owner,
): Promise<Response> {
  return as(actor.token)
    .post(`/cards/${cardId}/request-deletion`)
    .send(await bodyFor(actor, cardId));
}

export interface RequestRow {
  readonly status: string;
  readonly changeId: string;
  readonly purgeAuthorizedAt: Date | null;
}

export async function requestOf(cardId: string): Promise<RequestRow> {
  const [row] = await testDb().prisma.$queryRaw<RequestRow[]>`
    SELECT status::text AS status, change_id AS "changeId",
           purge_authorized_at AS "purgeAuthorizedAt"
      FROM card_deletion_requests WHERE card_id = ${cardId}::uuid ORDER BY created_at DESC`;
  if (row === undefined) throw new Error('The card has no deletion request.');
  return row;
}

const claimed = (changeId: string, cardId: string): ClaimedJob => ({
  id: uuidv7(),
  type: 'FINALIZE_CHANGE_WINDOW',
  payload: { changeId, cardId },
  attempts: 1,
  maxAttempts: 8,
  leaseGeneration: 1n,
});

/** Runs the finalizer of a change as the worker would. */
export const runFinalizer = (changeId: string, cardId: string) =>
  createFinalizeChangeWindowHandler({ prisma: testDb().prisma })(claimed(changeId, cardId));

/**
 * Closes the window of the card's deletion request, with a verified anchor, and runs its
 * finalizer: the request becomes `PURGE_AUTHORIZED`. A window is moved by writing the row, never
 * by a faked clock.
 */
export async function authorizePurge(cardId: string): Promise<string> {
  const { changeId } = await requestOf(cardId);
  await setChangeWindow(fixtureClient(), changeId, {
    disputeClosesAt: new Date(Date.now() - 60_000),
    anchorVerified: true,
  });
  expect(await runFinalizer(changeId, cardId)).toEqual({ outcome: 'succeeded' });
  return changeId;
}

type Send = (s: DeletionScene, card: PreparedCard) => Promise<Response>;

/**
 * Every command that a card under a pending deletion holds (`HELD`) or that stays open while it
 * waits and closes once its purge is authorized (`OPEN_WHILE_PENDING`), each as the person who
 * may send it, at the card's current version.
 */
export const HELD = {
  start: async (s, c) =>
    as(s.assignee.token)
      .post(`/cards/${c.cardId}/start`)
      .send(await bodyFor(s.assignee, c.cardId)),
  cancel: async (s, c) =>
    as(s.owner.token)
      .post(`/cards/${c.cardId}/cancel`)
      .send(await bodyFor(s.owner, c.cardId, { reason: recordSecret(`Reason ${uuidv7()}`) })),
  'edit-metadata': async (s, c) =>
    as(s.owner.token)
      .patch(`/cards/${c.cardId}`)
      .send(await bodyFor(s.owner, c.cardId, { priority: 'HIGH' })),
  'replace-assignment': async (s, c) =>
    as(s.owner.token)
      .post(`/cards/${c.cardId}/replace-assignment`)
      .send(await bodyFor(s.owner, c.cardId, { role: 'ASSIGNEE', newUserId: s.otherOwner.userId })),
  'attachment-finalize': async (s, c) =>
    as(s.assignee.token)
      .post(`/cards/${c.cardId}/attachments`)
      .send(await bodyFor(s.assignee, c.cardId, { uploadAttemptId: c.uploadAttemptId })),
  'attachment-remove': async (s, c) =>
    as(s.assignee.token)
      .post(`/attachments/${c.attachmentId}/remove`)
      .send(await bodyFor(s.assignee, c.cardId)),
  move: async (s, c) =>
    as(s.owner.token)
      .post(`/cards/${c.cardId}/move`)
      .send({
        operationId: uuidv7(),
        boardRevision: await boardRevisionOfCard(c.cardId),
        previousCardId: c.otherCardId,
        nextCardId: null,
      }),
} satisfies Record<string, Send>;

/** The comment commands: they succeed while the request is pending and are refused after it. */
export const COMMENTS = {
  'comment-create': async (s, c) =>
    as(s.assignee.token)
      .post(`/cards/${c.cardId}/comments`)
      .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) }),
  'comment-edit': async (s, c) =>
    as(s.assignee.token)
      .patch(`/comments/${c.commentId}`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: await commentRef(s.assignee.userId, c.commentId),
        body: recordSecret(`Comment ${uuidv7()}`),
      }),
  'comment-delete': async (s, c) =>
    as(s.assignee.token)
      .post(`/comments/${c.commentId}/delete`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: await commentRef(s.assignee.userId, c.commentId),
      }),
} satisfies Record<string, Send>;

const commentRef = (userId: string, commentId: string): Promise<string> =>
  commentContextRef(fixtureClient(), userId, commentId, { version: 1 });

/** The manual dispute against the card's deletion request, by its assignee. */
export async function disputeTheRequest(
  s: DeletionScene,
  cardId: string,
  targetChangeId: string,
): Promise<Response> {
  return as(s.assignee.token)
    .post(`/cards/${cardId}/disputes`)
    .send({
      operationId: uuidv7(),
      targetChangeId,
      reason: recordSecret(`Reason ${uuidv7()}`),
      expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
    });
}

/** A card at `PURGE_AUTHORIZED` with every kind of row and object that the purge removes. */
export interface PurgeSubject extends PreparedCard {
  readonly workspaceId: string;
  readonly boardId: string;
  readonly requesterUserId: string;
  /** A REMOVED file with its object. */
  readonly removedAttachmentId: string;
  readonly caseId: string;
  readonly notificationId: string;
  /** Receipts of the card: one by its card ID and one only by its target. */
  readonly receiptIds: readonly string[];
  /** A job of another type that names the card in its payload. */
  readonly otherJobId: string;
  /** A card of the same column that stays, behind the subject. */
  readonly neighbourPositionBefore: number;
}

const OPERATIONS_BUCKET = process.env.S3_BUCKET_OPERATIONS ?? '';

/**
 * A prepared card (a comment, an active file with its object, an unused upload attempt with its
 * temporary object) whose deletion was requested and whose purge is authorized, plus a removed
 * file with its object, a closed case, a notification, two receipts and one other job that name
 * it. The authorization and the upload attempts are moved into the past, so the drain margin has
 * passed; pass `drained: false` to keep the real times. The deletion is requested by `requester`,
 * the card's creator by default.
 */
export async function purgeReadyCard(
  s: DeletionScene,
  options: {
    readonly drained?: boolean;
    readonly requester?: { readonly token: string; readonly userId: string };
  } = {},
): Promise<PurgeSubject> {
  const card = await preparedCard(s);
  expect((await requestDeletion(s, card.cardId, options.requester)).status).toBe(200);
  await authorizePurge(card.cardId);
  const { cardId } = card;
  const removed = await insertAttachment(fixtureClient(), {
    cardId,
    state: 'REMOVED',
    withRemoval: true,
  });
  await appGet(StorageService).put(
    `attachments/cards/${cardId}/${removed.attachmentId}`,
    Buffer.from('removed file\n'),
    'text/plain',
  );
  const { caseId } = await insertDisputeCase(fixtureClient(), {
    cardId,
    status: 'CLOSED',
    closedAt: new Date(),
  });
  const { notificationId } = await insertNotification(fixtureClient(), { cardId });
  const byCard = await insertOperationReceipt(fixtureClient(), { cardId });
  const byTarget = await insertOperationReceipt(fixtureClient(), {
    targetType: 'card',
    targetId: cardId,
  });
  const otherJobId = await insertJob(fixtureClient(), {
    type: 'CLEAN_UPLOAD_ATTEMPT',
    payload: JSON.stringify({ uploadAttemptId: card.uploadAttemptId, cardId }),
  });
  if (options.drained !== false) await moveAuthorization(cardId, 7);
  const [other] = await testDb().prisma.$queryRaw<{ position: number }[]>`
    SELECT column_position AS position FROM cards WHERE id = ${card.otherCardId}::uuid`;
  const { changeId } = await requestOf(cardId);
  const [requester] = await testDb().prisma.$queryRaw<{ userId: string }[]>`
    SELECT actor_user_id AS "userId" FROM card_changes WHERE id = ${changeId}::uuid`;
  return {
    ...card,
    workspaceId: s.workspaceId,
    boardId: s.boardId,
    requesterUserId: requester?.userId ?? '',
    removedAttachmentId: removed.attachmentId,
    caseId,
    notificationId,
    receiptIds: [byCard.receiptId, byTarget.receiptId],
    otherJobId,
    neighbourPositionBefore: other?.position ?? -1,
  };
}

/** Moves the purge authorization and every upload attempt of the card `minutes` into the past. */
export async function moveAuthorization(cardId: string, minutes: number): Promise<void> {
  await fixtureClient().query(
    `UPDATE card_deletion_requests
        SET purge_authorized_at = now() - $2::integer * interval '1 minute'
      WHERE card_id = $1 AND status = 'PURGE_AUTHORIZED'`,
    [cardId, minutes],
  );
  await fixtureClient().query(
    `UPDATE upload_attempts SET expires_at = now() - $2::integer * interval '1 minute'
      WHERE card_id = $1`,
    [cardId, minutes],
  );
}

/**
 * Claims the card's PURGE_CARD job as the runner would: RUNNING, one more attempt, one more lease
 * generation. The handler is then called with the returned job, whose payload is the stored one.
 * `idempotencyKey` names a
 * replacement job; the default is the job the purge authorization enqueued.
 */
export async function claimPurgeJob(
  cardId: string,
  idempotencyKey = `PURGE_CARD:${cardId}`,
): Promise<ClaimedJob> {
  const [row] = await testDb().prisma.$queryRaw<
    {
      id: string;
      payload: unknown;
      attempts: number;
      maxAttempts: number;
      leaseGeneration: bigint;
    }[]
  >`
    UPDATE jobs
       SET status = 'RUNNING', attempts = attempts + 1, lease_generation = lease_generation + 1,
           lease_owner = 'test', lease_expires_at = now() + interval '60 seconds'
     WHERE idempotency_key = ${idempotencyKey}
    RETURNING id, payload, attempts, max_attempts AS "maxAttempts", lease_generation AS "leaseGeneration"`;
  if (row === undefined) throw new Error('The card has no purge job.');
  return {
    id: row.id,
    type: 'PURGE_CARD',
    payload: row.payload,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    leaseGeneration: row.leaseGeneration,
  };
}

/** The keys under both prefixes of a card in the attachments bucket. */
export async function cardObjects(cardId: string): Promise<string[]> {
  const storage = appGet(StorageService);
  return [
    ...(await storage.list(`attachments/cards/${cardId}/`)),
    ...(await storage.list(`uploads/cards/${cardId}/`)),
  ].sort();
}

/** The JSON body of one entry of the deletion journal. */
export async function journalBody(key: string): Promise<Record<string, unknown>> {
  const answer = await appGet(S3Client).send(
    new GetObjectCommand({ Bucket: OPERATIONS_BUCKET, Key: key }),
  );
  return JSON.parse((await answer.Body?.transformToString()) ?? '{}') as Record<string, unknown>;
}

/** Removes every version of a card's journal entries, with the bypass permission a test has. */
export async function removeJournal(cardIds: readonly string[]): Promise<void> {
  const operations = appGet(OperationsStorage);
  for (const cardId of cardIds) {
    for (const { key, versionId } of await operations.listVersions(`deletion-journal/${cardId}/`)) {
      await appGet(S3Client).send(
        new DeleteObjectCommand({
          Bucket: OPERATIONS_BUCKET,
          Key: key,
          VersionId: versionId,
          BypassGovernanceRetention: true,
        }),
      );
    }
  }
}
