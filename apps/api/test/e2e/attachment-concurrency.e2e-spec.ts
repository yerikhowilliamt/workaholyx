// V-07, the upload part (System Design §9.2, §4.8.3, FR-22), on real PostgreSQL and the Compose
// MinIO. Two finalizations compete for the fifth slot of a card, two finalize one attempt, and an
// uploader loses access before their finalization; the first transaction is held before COMMIT by the barrier, the
// second is shown waiting in pg_stat_activity and pg_locks, never inferred from timing; then the
// committed state is read.
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { finalizeAttachmentResultSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import { cardContextRef, insertAttachment, insertBoard, objectionOf } from '../support/fixtures';
import {
  appGet,
  as,
  expectError,
  expectRecorded,
  fixtureClient,
  lockWaiterPid,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  useBarrier,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

const resultEnvelope = successEnvelopeSchema(finalizeAttachmentResultSchema);
const BUCKET = process.env.S3_BUCKET_ATTACHMENTS ?? '';

interface Setup {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
  readonly cardId: string;
}

async function setup(): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [reviewer.workspaceEpisodeId],
  );
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  const created = await as(owner.token)
    .post(`/boards/${boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: assignee.userId,
      reviewerUserId: reviewer.userId,
    });
  expect(created.status).toBe(200);
  const { cardId } = (created.body as { data: { cardId: string } }).data;
  return { organizationId, workspaceId, owner, assignee, reviewer, cardId };
}

/** A stored attempt of `actor` through the upload route. */
async function upload(actor: WorkspaceActor, cardId: string): Promise<string> {
  const response = await as(actor.token)
    .post(`/cards/${cardId}/upload-attempts`)
    .query({ filename: recordSecret(`file-${uuidv7()}.txt`) })
    .set('Content-Type', 'application/octet-stream')
    .send(Buffer.from(`${recordSecret(`Notes ${uuidv7()}`)}\n`));
  expect(response.status).toBe(200);
  return (response.body as { data: { uploadAttemptId: string } }).data.uploadAttemptId;
}

/**
 * A card token for `actor` based on `version`: the server refuses a token issued to another user
 * or for another version than the body's.
 */
const refFor = (actor: WorkspaceActor, cardId: string, version: number) =>
  cardContextRef(fixtureClient(), actor.userId, cardId, { version });

const finalize = async (
  actor: WorkspaceActor,
  cardId: string,
  uploadAttemptId: string,
  operationId = uuidv7(),
) =>
  as(actor.token)
    .post(`/cards/${cardId}/attachments`)
    .send({
      operationId,
      expectedVersion: 0,
      contextRef: await refFor(actor, cardId, 0),
      uploadAttemptId,
    })
    .then((response: Response) => response);

async function queryOf(pid: number): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ query: string }[]>`
    SELECT query FROM pg_stat_activity WHERE pid = ${pid}`;
  return row?.query ?? '';
}

async function activeFiles(cardId: string): Promise<string[]> {
  const rows = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM attachments WHERE card_id = ${cardId}::uuid AND state = 'ACTIVE' ORDER BY id`;
  return rows.map(({ id }) => id);
}

async function receiptOf(
  operationId: string,
): Promise<{ status: string; code: string } | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ status: string; code: string }[]>`
    SELECT status::text AS status, outcome_code AS code
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

describe('V-07: two finalizations compete for the fifth slot', () => {
  it('the second waits on the card row, then reads five files and answers ATTACHMENT_LIMIT_REACHED, stored', async () => {
    const s = await setup();
    const first = await upload(s.assignee, s.cardId);
    const second = await upload(s.reviewer, s.cardId);
    for (let index = 0; index < 4; index += 1) {
      await insertAttachment(fixtureClient(), { cardId: s.cardId });
    }
    const barrier = useBarrier();
    const held = barrier.checkpoint('first finalization before COMMIT', 'beforeCommit', {
      label: 'attachment.finalize',
    });
    const one = finalize(s.assignee, s.cardId, first);
    await held.reached;
    const secondOperation = uuidv7();
    const two = finalize(s.reviewer, s.cardId, second, secondOperation);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.waitEventType).toBe('Lock');
    // It waits for the card row the first one holds FOR UPDATE, before it counts the files.
    expect(await queryOf(waiter)).toMatch(/FROM "cards"[\s\S]*FOR UPDATE/);
    const [ungranted] = await testDb().prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::integer AS count FROM pg_locks WHERE pid = ${waiter} AND NOT granted`;
    expect(ungranted?.count).toBe(1);
    held.release();

    const applied = await one;
    expect(applied.status).toBe(200);
    expect(resultEnvelope.parse(applied.body).data).toEqual({
      cardId: s.cardId,
      version: 1,
      attachmentId: first,
    });
    expectError(await two, 'ATTACHMENT_LIMIT_REACHED', 409);
    expect(await receiptOf(secondOperation)).toEqual({
      status: 'REJECTED',
      code: 'ATTACHMENT_LIMIT_REACHED',
    });
    const files = await activeFiles(s.cardId);
    expect(files).toHaveLength(5);
    expect(files).toContain(first);
    expect(files).not.toContain(second);
    const [card] = await testDb().prisma.$queryRaw<{ version: number }[]>`
      SELECT version::integer AS version FROM cards WHERE id = ${s.cardId}::uuid`;
    expect(card?.version).toBe(1);
  });
});

describe('two finalizations of one attempt', () => {
  it('the second passes the read before its transaction, waits on the card row, then finds the attempt FINALIZED: UPLOAD_ATTEMPT_UNUSABLE, stored', async () => {
    const s = await setup();
    const attemptId = await upload(s.assignee, s.cardId);
    const barrier = useBarrier();
    const held = barrier.checkpoint('first finalization before COMMIT', 'beforeCommit', {
      label: 'attachment.finalize',
    });
    const one = finalize(s.assignee, s.cardId, attemptId);
    await held.reached;
    // Based on the version the first one commits, so neither the version nor the stale rule refuses
    // it: only the attempt read again under the lock can.
    const secondOperation = uuidv7();
    const two = as(s.assignee.token)
      .post(`/cards/${s.cardId}/attachments`)
      .send({
        operationId: secondOperation,
        expectedVersion: 1,
        contextRef: await refFor(s.assignee, s.cardId, 1),
        uploadAttemptId: attemptId,
      })
      .then((response: Response) => response);
    const waiter = await lockWaiterPid();
    await waitUntilBlocked(testDb().prisma, waiter);
    expect(await queryOf(waiter)).toMatch(/FROM "cards"[\s\S]*FOR UPDATE/);
    held.release();

    expect((await one).status).toBe(200);
    expectError(await two, 'UPLOAD_ATTEMPT_UNUSABLE', 409);
    expect(await receiptOf(secondOperation)).toEqual({
      status: 'REJECTED',
      code: 'UPLOAD_ATTEMPT_UNUSABLE',
    });
    expect(await activeFiles(s.cardId)).toEqual([attemptId]);
    const [card] = await testDb().prisma.$queryRaw<{ version: number }[]>`
      SELECT version::integer AS version FROM cards WHERE id = ${s.cardId}::uuid`;
    expect(card?.version).toBe(1);
  });
});

describe('an attempt that expires between its copy and the card lock', () => {
  it('is read again under the lock: UPLOAD_ATTEMPT_UNUSABLE, stored, no file', async () => {
    const s = await setup();
    const holder = await upload(s.reviewer, s.cardId);
    const late = await upload(s.assignee, s.cardId);
    const barrier = useBarrier();
    const held = barrier.checkpoint('another finalization before COMMIT', 'beforeCommit', {
      label: 'attachment.finalize',
    });
    const one = finalize(s.reviewer, s.cardId, holder);
    await held.reached;
    const operationId = uuidv7();
    const two = finalize(s.assignee, s.cardId, late, operationId);
    const waiter = await lockWaiterPid();
    await waitUntilBlocked(testDb().prisma, waiter);
    expect(await queryOf(waiter)).toMatch(/FROM "cards"[\s\S]*FOR UPDATE/);
    // Copied while live; it expires while the finalization waits for the card row.
    await fixtureClient().query(
      "UPDATE upload_attempts SET expires_at = now() - interval '1 second' WHERE id = $1",
      [late],
    );
    held.release();

    expect((await one).status).toBe(200);
    expectError(await two, 'UPLOAD_ATTEMPT_UNUSABLE', 409);
    expect(await receiptOf(operationId)).toEqual({
      status: 'REJECTED',
      code: 'UPLOAD_ATTEMPT_UNUSABLE',
    });
    expect(await activeFiles(s.cardId)).toEqual([holder]);
  });
});

describe('V-07: access revoked before finalization', () => {
  async function temporaryObjects(cardId: string): Promise<string[]> {
    const listed = await appGet(S3Client).send(
      new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `uploads/cards/${cardId}/` }),
    );
    return (listed.Contents ?? []).map((item) => item.Key ?? '');
  }

  it('a finalization waiting behind the uploader’s removal answers 404 and registers nothing; the temporary object stays', async () => {
    const s = await setup();
    const attemptId = await upload(s.assignee, s.cardId);
    const barrier = useBarrier();
    const held = barrier.checkpoint('removal before COMMIT', 'beforeCommit', {
      label: 'membership.remove',
    });
    const removal = as(s.owner.token)
      .post(`/workspaces/${s.workspaceId}/members/${s.assignee.workspaceEpisodeId ?? ''}/remove`)
      .then((response: Response) => response);
    await held.reached;
    const operationId = uuidv7();
    const pending = finalize(s.assignee, s.cardId, attemptId, operationId);
    const waiter = await lockWaiterPid();
    await waitUntilBlocked(testDb().prisma, waiter);
    expect(await queryOf(waiter)).toMatch(/FROM "organizations"[\s\S]*FOR SHARE/);
    held.release();
    expect((await removal).status).toBe(200);
    expectError(await pending, 'NOT_FOUND', 404);
    expect(await receiptOf(operationId)).toBeUndefined();
    expect(await activeFiles(s.cardId)).toEqual([]);
    expect(await temporaryObjects(s.cardId)).toEqual([`uploads/cards/${s.cardId}/${attemptId}`]);
  });

  it('a deactivated uploader gets 403; a replaced one 403, stored; neither registers a file', async () => {
    const s = await setup();
    const assigneeAttempt = await upload(s.assignee, s.cardId);
    const reviewerAttempt = await upload(s.reviewer, s.cardId);
    const deactivate = await as(s.owner.token).post(
      `/workspaces/${s.workspaceId}/members/${s.reviewer.workspaceEpisodeId ?? ''}/deactivate`,
    );
    expect(deactivate.status).toBe(200);
    expectError(await finalize(s.reviewer, s.cardId, reviewerAttempt), 'FORBIDDEN', 403);

    // The deactivation holds the reviewer assignment; the owner replaces it through the API.
    const replacement = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [replacement.workspaceEpisodeId],
    );
    const replaced = await as(s.owner.token)
      .post(`/cards/${s.cardId}/replace-assignment`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await refFor(s.owner, s.cardId, 0),
        role: 'REVIEWER',
        newUserId: replacement.userId,
      });
    expect(replaced.status).toBe(200);
    const reactivate = await as(s.owner.token).post(
      `/workspaces/${s.workspaceId}/members/${s.reviewer.workspaceEpisodeId ?? ''}/reactivate`,
    );
    expect(reactivate.status).toBe(200);
    const operationId = uuidv7();
    const refused = await as(s.reviewer.token)
      .post(`/cards/${s.cardId}/attachments`)
      .send({
        operationId,
        expectedVersion: 1,
        contextRef: await refFor(s.reviewer, s.cardId, 1),
        uploadAttemptId: reviewerAttempt,
      });
    expectError(refused, 'FORBIDDEN', 403);
    expect(await receiptOf(operationId)).toEqual({ status: 'REJECTED', code: 'FORBIDDEN' });
    expect(await activeFiles(s.cardId)).toEqual([]);
    expect(await temporaryObjects(s.cardId)).toContain(
      `uploads/cards/${s.cardId}/${reviewerAttempt}`,
    );
    // The assignee kept the assignment and still finalizes.
    const kept = await as(s.assignee.token)
      .post(`/cards/${s.cardId}/attachments`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 1,
        contextRef: await refFor(s.assignee, s.cardId, 1),
        uploadAttemptId: assigneeAttempt,
      });
    expect(kept.status).toBe(200);
  });
});

// A removal holds the card row like a finalization (System Design §4.8.3: both take the board
// FOR SHARE and the card FOR UPDATE). Whatever waits behind it reads the card and the file only
// after the lock, so it sees the version and the free slot the removal committed.
describe('a removal holds the card', () => {
  const remove = async (actor: WorkspaceActor, attachmentId: string, operationId = uuidv7()) => {
    const [file] = await testDb().prisma.$queryRaw<{ cardId: string }[]>`
      SELECT card_id::text AS "cardId" FROM attachments WHERE id = ${attachmentId}::uuid`;
    return as(actor.token)
      .post(`/attachments/${attachmentId}/remove`)
      .send({
        operationId,
        expectedVersion: 1,
        contextRef: await refFor(actor, file?.cardId ?? attachmentId, 1),
      })
      .then((response: Response) => response);
  };

  async function removalChanges(cardId: string): Promise<number> {
    const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::integer AS count FROM card_changes
       WHERE card_id = ${cardId}::uuid AND change_type = 'ATTACHMENT_REMOVED'`;
    return row?.count ?? 0;
  }

  // System Design §4.8.2 step 4: the second removal overlaps the first, which is still
  // disputable, so once it has waited and read the committed change it is recorded as an objection.
  it('a second removal of the same file from the same base waits on the card row, then is recorded against the first', async () => {
    const s = await setup();
    const attemptId = await upload(s.assignee, s.cardId);
    expect((await finalize(s.assignee, s.cardId, attemptId)).status).toBe(200);
    const barrier = useBarrier();
    const held = barrier.checkpoint('first removal before COMMIT', 'beforeCommit', {
      label: 'attachment.remove',
    });
    const one = remove(s.owner, attemptId);
    await held.reached;
    const secondOperation = uuidv7();
    const two = remove(s.owner, attemptId, secondOperation);
    const waiter = await lockWaiterPid();
    const wait = await waitUntilBlocked(testDb().prisma, waiter);
    expect(wait.waitEventType).toBe('Lock');
    expect(await queryOf(waiter)).toMatch(/FROM "cards"[\s\S]*FOR UPDATE/);
    held.release();

    expect((await one).status).toBe(200);
    const data = expectRecorded(await two);
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      targetType: 'ATTACHMENT_REMOVED',
    });
    expect(await receiptOf(secondOperation)).toEqual({
      status: 'DISPUTE_RECORDED',
      code: 'DISPUTE_RECORDED',
    });
    expect(await removalChanges(s.cardId)).toBe(1);
    expect(await activeFiles(s.cardId)).toEqual([]);
    const [card] = await testDb().prisma.$queryRaw<{ version: number }[]>`
      SELECT version::integer AS version FROM cards WHERE id = ${s.cardId}::uuid`;
    expect(card?.version).toBe(2);
  });

  it('a finalization of a sixth file waits on the card row, then finds the slot the removal freed', async () => {
    const s = await setup();
    // Both attempts are stored while the card still has room: the upload route refuses a full card.
    for (let index = 0; index < 3; index += 1) {
      await insertAttachment(fixtureClient(), { cardId: s.cardId });
    }
    const removed = await upload(s.assignee, s.cardId);
    const sixth = await upload(s.reviewer, s.cardId);
    expect((await finalize(s.assignee, s.cardId, removed)).status).toBe(200);
    await insertAttachment(fixtureClient(), { cardId: s.cardId });
    expect(await activeFiles(s.cardId)).toHaveLength(5);

    const barrier = useBarrier();
    const held = barrier.checkpoint('removal before COMMIT', 'beforeCommit', {
      label: 'attachment.remove',
    });
    const one = remove(s.owner, removed);
    await held.reached;
    const operationId = uuidv7();
    const two = as(s.reviewer.token)
      .post(`/cards/${s.cardId}/attachments`)
      .send({
        operationId,
        expectedVersion: 1,
        contextRef: await refFor(s.reviewer, s.cardId, 1),
        uploadAttemptId: sixth,
      })
      .then((response: Response) => response);
    const waiter = await lockWaiterPid();
    await waitUntilBlocked(testDb().prisma, waiter);
    expect(await queryOf(waiter)).toMatch(/FROM "cards"[\s\S]*FOR UPDATE/);
    held.release();

    expect((await one).status).toBe(200);
    expect(resultEnvelope.parse((await two).body).data).toEqual({
      cardId: s.cardId,
      version: 3,
      attachmentId: sixth,
    });
    expect(await receiptOf(operationId)).toEqual({ status: 'APPLIED', code: 'OK' });
    const files = await activeFiles(s.cardId);
    expect(files).toHaveLength(5);
    expect(files).toContain(sixth);
    expect(files).not.toContain(removed);
  });
});
