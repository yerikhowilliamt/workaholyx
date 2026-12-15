// File finalize and remove against System Design §4.8.2 steps 3 to 5 and the freeze (B10.3),
// through HTTP on real PostgreSQL and MinIO. A file command writes one file, so two commands on
// different files never conflict. A command that conflicts with a change that can still be
// disputed is recorded as an objection of the card's case and answers 200 DISPUTE_RECORDED; one
// against a settled change answers STALE_FINAL. While a case is open the card is frozen for file
// commands (CARD_UNDER_CASE), judged after the classification and before the applicability
// checks, so a conflicting command still joins the case. Every file name and text is a recorded
// secret: none may reach a log line or a receipt.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { StorageService } from '../../src/common/storage/storage.service';
import {
  cardContextRef,
  insertAttachment,
  insertBoard,
  insertDisputeCase,
  insertUploadAttempt,
  objectionOf,
  setChangeWindow,
} from '../support/fixtures';
import {
  appGet,
  as,
  expectError,
  expectNoSecretLogged,
  expectRecorded,
  fixtureClient,
  logged,
  logMark,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  testDb,
  uniqueBoardName,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

interface Setup {
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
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
  return { boardId, owner, assignee, reviewer };
}

async function newCard(s: Setup): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: s.assignee.userId,
      reviewerUserId: s.reviewer.userId,
    });
  expect(response.status).toBe(200);
  return (response.body as { data: { cardId: string } }).data.cardId;
}

async function versionOf(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ version: number }[]>`
    SELECT version::integer AS version FROM cards WHERE id = ${cardId}::uuid`;
  return row?.version ?? -1;
}

const tokenFor = (actor: WorkspaceActor, cardId: string, version: number) =>
  cardContextRef(fixtureClient(), actor.userId, cardId, { version });

const temporaryKey = (cardId: string, attemptId: string) => `uploads/cards/${cardId}/${attemptId}`;

/** A stored upload attempt of `actor` with its temporary object, as the upload route leaves it. */
async function storedAttempt(
  actor: WorkspaceActor,
  cardId: string,
  expiresAt?: Date,
): Promise<string> {
  const { uploadAttemptId } = await insertUploadAttempt(fixtureClient(), {
    cardId,
    actorUserId: actor.userId,
    declaredFilename: recordSecret(`file-${uuidv7()}.txt`),
    status: 'STORED',
    expiresAt,
  });
  await appGet(StorageService).put(
    temporaryKey(cardId, uploadAttemptId),
    Buffer.from(recordSecret(`Notes ${uuidv7()}`)),
    'text/plain',
  );
  return uploadAttemptId;
}

interface Sent {
  readonly operationId: string;
  readonly body: Record<string, unknown>;
}

async function finalizeBody(
  actor: WorkspaceActor,
  cardId: string,
  attemptId: string,
  version: number,
): Promise<Sent> {
  const operationId = uuidv7();
  return {
    operationId,
    body: {
      operationId,
      expectedVersion: version,
      contextRef: await tokenFor(actor, cardId, version),
      uploadAttemptId: attemptId,
    },
  };
}

async function removeBody(actor: WorkspaceActor, cardId: string, version: number): Promise<Sent> {
  const operationId = uuidv7();
  return {
    operationId,
    body: {
      operationId,
      expectedVersion: version,
      contextRef: await tokenFor(actor, cardId, version),
    },
  };
}

const finalize = (actor: WorkspaceActor, cardId: string, sent: Sent) =>
  as(actor.token)
    .post(`/cards/${cardId}/attachments`)
    .send(sent.body)
    .then((response) => response);
const remove = (actor: WorkspaceActor, fileId: string, sent: Sent) =>
  as(actor.token)
    .post(`/attachments/${fileId}/remove`)
    .send(sent.body)
    .then((response) => response);

/** Uploads and finalizes a file of `actor` at the card's current version; returns its ID. */
async function addFile(actor: WorkspaceActor, cardId: string): Promise<string> {
  const attemptId = await storedAttempt(actor, cardId);
  const response = await finalize(
    actor,
    cardId,
    await finalizeBody(actor, cardId, attemptId, await versionOf(cardId)),
  );
  expect(response.status).toBe(200);
  return attemptId;
}

async function applyRemove(actor: WorkspaceActor, cardId: string, fileId: string): Promise<void> {
  const response = await remove(
    actor,
    fileId,
    await removeBody(actor, cardId, await versionOf(cardId)),
  );
  expect(response.status).toBe(200);
  expect((response.body as { code: string }).code).toBe('OK');
}

async function step(actor: WorkspaceActor, cardId: string, route: string, fields = {}) {
  const version = await versionOf(cardId);
  const response = await as(actor.token)
    .post(`/cards/${cardId}/${route}`)
    .send({
      operationId: uuidv7(),
      expectedVersion: version,
      contextRef: await tokenFor(actor, cardId, version),
      ...fields,
    });
  expect(response.status).toBe(200);
}

interface ChangeRow {
  readonly id: string;
  readonly type: string;
}

async function lastOf(cardId: string, type: string): Promise<ChangeRow> {
  const rows = await testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, change_type::text AS type FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = ${type}::card_change_type ORDER BY sequence`;
  const row = rows.at(-1);
  if (row === undefined) throw new Error(`The card has no ${type} change.`);
  return row;
}

async function casesOf(cardId: string): Promise<{ id: string; revision: number }[]> {
  return testDb().prisma.$queryRaw`
    SELECT id, case_revision::integer AS revision FROM dispute_cases
     WHERE card_id = ${cardId}::uuid ORDER BY created_at, id`;
}

async function objectionCount(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM dispute_objections o
      JOIN dispute_cases d ON d.id = o.case_id WHERE d.card_id = ${cardId}::uuid`;
  return row?.count ?? -1;
}

async function receiptOf(
  operationId: string,
): Promise<{ status: string; outcomeCode: string } | undefined> {
  const [row] = await testDb().prisma.$queryRaw<{ status: string; outcomeCode: string }[]>`
    SELECT status::text AS status, outcome_code AS "outcomeCode"
      FROM operation_receipts WHERE id = ${operationId}::uuid`;
  return row;
}

async function activeFiles(cardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::integer AS count FROM attachments
     WHERE card_id = ${cardId}::uuid AND state = 'ACTIVE'`;
  return row?.count ?? -1;
}

async function expectNoCase(cardId: string): Promise<void> {
  expect(await casesOf(cardId)).toEqual([]);
  expect(await objectionCount(cardId)).toBe(0);
}

// ---------------------------------------------------------------------------------------------

describe('step 3: the write set is the file itself', () => {
  it('removing another file after a removal runs: two files of a card never conflict', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const first = await addFile(s.assignee, cardId);
    const second = await addFile(s.assignee, cardId);
    const base = await versionOf(cardId);
    const held = await removeBody(s.owner, cardId, base);
    await applyRemove(s.owner, cardId, first);

    const response = await remove(s.owner, second, held);

    expect(response.status).toBe(200);
    expect((response.body as { code: string }).code).toBe('OK');
    expect(await activeFiles(cardId)).toBe(0);
    await expectNoCase(cardId);
  });
});

describe('step 3: a removal names its file whatever happened to the file since', () => {
  it('a removal of a file a decision has restored still stands for that file only: removing another file is not a conflict', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const first = await addFile(s.assignee, cardId);
    const second = await addFile(s.assignee, cardId);
    const base = await versionOf(cardId);
    const held = await removeBody(s.owner, cardId, base);
    await applyRemove(s.owner, cardId, first);
    // What a decision that restores the file does to the row (ERD §2.4): the removal pointer clears.
    await fixtureClient().query(
      "UPDATE attachments SET state = 'ACTIVE', removed_change_id = NULL WHERE id = $1",
      [first],
    );

    const response = await remove(s.owner, second, held);

    expect(response.status).toBe(200);
    expect((response.body as { code: string }).code).toBe('OK');
    await expectNoCase(cardId);
  });

  it('a stale removal of the restored file itself is still recorded against its removal', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const base = await versionOf(cardId);
    const held = await removeBody(s.owner, cardId, base);
    await applyRemove(s.owner, cardId, file);
    const removal = await lastOf(cardId, 'ATTACHMENT_REMOVED');
    // What a decision that restores the file does to the row (ERD §2.4): the removal pointer clears.
    await fixtureClient().query(
      "UPDATE attachments SET state = 'ACTIVE', removed_change_id = NULL WHERE id = $1",
      [file],
    );

    const data = expectRecorded(await remove(s.owner, file, held));

    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      targetId: removal.id,
      targetType: 'ATTACHMENT_REMOVED',
    });
  });
});

describe('step 4: a conflict with a change that can still be disputed is recorded', () => {
  it('records a second removal of the same file from the same base, against the first removal', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const base = await versionOf(cardId);
    const held = await removeBody(s.owner, cardId, base);
    await applyRemove(s.owner, cardId, file);
    const target = await lastOf(cardId, 'ATTACHMENT_REMOVED');

    const data = expectRecorded(await remove(s.owner, file, held));

    expect(Object.keys(data).sort()).toEqual(['cardId', 'caseId', 'objectionId', 'version']);
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      status: 'ACCEPTED',
      targetId: target.id,
      targetType: 'ATTACHMENT_REMOVED',
      targetFinality: 'UNDER_CASE',
      proposed: { command: 'attachment.remove', expectedVersion: base },
    });
    expect(await casesOf(cardId)).toHaveLength(1);
    expect(await receiptOf(held.operationId)).toEqual({
      status: 'DISPUTE_RECORDED',
      outcomeCode: 'DISPUTE_RECORDED',
    });
  });

  it('records a removal based before the file was added, against the finalization that added it', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const before = await versionOf(cardId);
    const held = await removeBody(s.owner, cardId, before);
    const file = await addFile(s.assignee, cardId);
    const added = await lastOf(cardId, 'ATTACHMENT_ADDED');

    const data = expectRecorded(await remove(s.owner, file, held));

    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      targetId: added.id,
      targetType: 'ATTACHMENT_ADDED',
    });
    expect(await activeFiles(cardId)).toBe(1);
  });

  it('records a second finalization of the same attempt from a base before the first, and keeps its temporary object', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee, cardId);
    const base = await versionOf(cardId);
    const held = await finalizeBody(s.assignee, cardId, attemptId, base);
    const first = await finalize(
      s.assignee,
      cardId,
      await finalizeBody(s.assignee, cardId, attemptId, base),
    );
    expect(first.status).toBe(200);
    const added = await lastOf(cardId, 'ATTACHMENT_ADDED');

    const data = expectRecorded(await finalize(s.assignee, cardId, held));

    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      kind: 'CONFLICT_PROPOSAL',
      targetId: added.id,
      targetType: 'ATTACHMENT_ADDED',
      proposed: { command: 'attachment.finalize', uploadAttemptId: attemptId },
    });
    expect(await activeFiles(cardId)).toBe(1);
  });

  // A recorded finalization moves nothing: its temporary object stays where the upload route put it.
  it('keeps the temporary object of a finalization that was recorded against a submission', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee, cardId);
    await step(s.assignee, cardId, 'start');
    const held = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });

    expectRecorded(await finalize(s.assignee, cardId, held));

    expect(await activeFiles(cardId)).toBe(0);
    await expect(
      appGet(StorageService).head(temporaryKey(cardId, attemptId)),
    ).resolves.toBeDefined();
  });

  it('records a command valid at its base and invalid now only because a submission locked the files', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await step(s.assignee, cardId, 'start');
    const held = await removeBody(s.owner, cardId, await versionOf(cardId));
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });
    const submitted = await lastOf(cardId, 'SUBMITTED');

    const data = expectRecorded(await remove(s.owner, file, held));

    // The file is in the route, not the body, so the stored proposal must carry it.
    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      targetId: submitted.id,
      targetType: 'SUBMITTED',
      proposed: { command: 'attachment.remove', attachmentId: file },
    });
    expect(await activeFiles(cardId)).toBe(1);
  });

  // System Design §4.8.2 step 1 (a file cap is never a conflict, FR-29) and step 4 (valid at its
  // base): the card was full at its base and still is, so the cap answers, not the submission.
  it('a finalization on a card already full at its base answers ATTACHMENT_LIMIT_REACHED and records nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (let index = 0; index < 5; index += 1) {
      await insertAttachment(fixtureClient(), { cardId });
    }
    const attemptId = await storedAttempt(s.assignee, cardId);
    await step(s.assignee, cardId, 'start');
    const held = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });

    expectError(await finalize(s.assignee, cardId, held), 'ATTACHMENT_LIMIT_REACHED', 409);

    await expectNoCase(cardId);
  });

  // Step 1 holds whatever changed since the base: the cap is read now, never judged by the base.
  it('a finalization on a card that became full after its base answers ATTACHMENT_LIMIT_REACHED and records nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (let index = 0; index < 4; index += 1) {
      await insertAttachment(fixtureClient(), { cardId });
    }
    const late = await storedAttempt(s.owner, cardId);
    const held = await finalizeBody(s.owner, cardId, late, await versionOf(cardId));
    await addFile(s.assignee, cardId);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });

    expectError(await finalize(s.owner, cardId, held), 'ATTACHMENT_LIMIT_REACHED', 409);

    await expectNoCase(cardId);
  });

  it('a finalization of an attempt that expired before its base answers UPLOAD_ATTEMPT_UNUSABLE and records nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee, cardId, new Date(Date.now() - 1000));
    await step(s.assignee, cardId, 'start');
    const held = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });

    expectError(await finalize(s.assignee, cardId, held), 'UPLOAD_ATTEMPT_UNUSABLE', 409);

    await expectNoCase(cardId);
  });

  it('a removal of a file added and removed after its base answers ATTACHMENT_NOT_ACTIVE: it was not active at its base either', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee, cardId);
    const held = await removeBody(s.owner, cardId, await versionOf(cardId));
    const added = await finalize(
      s.assignee,
      cardId,
      await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId)),
    );
    expect(added.status).toBe(200);
    await applyRemove(s.owner, cardId, attemptId);

    expectError(await remove(s.owner, attemptId, held), 'ATTACHMENT_NOT_ACTIVE', 409);

    await expectNoCase(cardId);
  });

  // Three ways an attempt cannot be used, each after a submission locked the files since the base.
  it.each([
    [
      'expired after its base',
      async (s: Setup, cardId: string) => {
        const attemptId = await storedAttempt(s.assignee, cardId);
        return {
          attemptId,
          afterBase: () =>
            fixtureClient().query(
              `UPDATE upload_attempts SET expires_at = now() - interval '1 second' WHERE id = $1`,
              [attemptId],
            ),
        };
      },
    ],
    [
      'of another card',
      async (s: Setup) => ({
        attemptId: await storedAttempt(s.assignee, await newCard(s)),
        afterBase: () => Promise.resolve(),
      }),
    ],
    [
      'finalized before its base',
      async (s: Setup, cardId: string) => ({
        attemptId: await addFile(s.assignee, cardId),
        afterBase: () => Promise.resolve(),
      }),
    ],
  ])('an attempt %s answers UPLOAD_ATTEMPT_UNUSABLE and records nothing', async (_, make) => {
    const s = await setup();
    const cardId = await newCard(s);
    const { attemptId, afterBase } = await make(s, cardId);
    await step(s.assignee, cardId, 'start');
    const held = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));
    await afterBase();
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });

    expectError(await finalize(s.assignee, cardId, held), 'UPLOAD_ATTEMPT_UNUSABLE', 409);

    await expectNoCase(cardId);
  });

  // Files locked at its base and now: the status answers even when its own rule refuses too.
  it('a removal of a file that is not active, with the files locked at its base and now, answers ATTACHMENTS_LOCKED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await applyRemove(s.owner, cardId, file);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });
    const held = await removeBody(s.owner, cardId, await versionOf(cardId));
    await step(s.reviewer, cardId, 'begin-review');

    expectError(await remove(s.owner, file, held), 'ATTACHMENTS_LOCKED', 409);

    await expectNoCase(cardId);
  });

  // A card full at its base and emptied since is not full now, so the cap does not refuse it: what
  // is left is the submission that locked the files.
  it('a finalization on a card full at its base and emptied since is recorded against the submission', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const inserted: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      inserted.push((await insertAttachment(fixtureClient(), { cardId })).attachmentId);
    }
    const attemptId = await storedAttempt(s.assignee, cardId);
    const held = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));
    await applyRemove(s.owner, cardId, inserted[0] ?? '');
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });
    const submitted = await lastOf(cardId, 'SUBMITTED');

    const data = expectRecorded(await finalize(s.assignee, cardId, held));

    expect(await objectionOf(fixtureClient(), data.objectionId)).toMatchObject({
      targetId: submitted.id,
    });
  });

  it('a removal of a file that was not active at its base answers ATTACHMENT_NOT_ACTIVE and records nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await applyRemove(s.owner, cardId, file);
    await step(s.assignee, cardId, 'start');
    const held = await removeBody(s.owner, cardId, await versionOf(cardId));
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });

    expectError(await remove(s.owner, file, held), 'ATTACHMENT_NOT_ACTIVE', 409);

    await expectNoCase(cardId);
  });

  it('a base that was already locked answers ATTACHMENTS_LOCKED and records nothing', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });
    const sent = await removeBody(s.owner, cardId, await versionOf(cardId));

    expectError(await remove(s.owner, file, sent), 'ATTACHMENTS_LOCKED', 409);

    await expectNoCase(cardId);
  });
});

describe('step 5: a settled change answers STALE_FINAL', () => {
  it.each([
    ['final', { finality: 'FINAL' as const }],
    ['resolved', { finality: 'RESOLVED' as const }],
    [
      'closed with a verified anchor',
      { disputeClosesAt: new Date(Date.now() - 60_000), anchorVerified: true },
    ],
  ])(
    'a second removal against a removal that is %s: STALE_FINAL, stored, no case',
    async (_, window) => {
      const s = await setup();
      const cardId = await newCard(s);
      const file = await addFile(s.assignee, cardId);
      const held = await removeBody(s.owner, cardId, await versionOf(cardId));
      await applyRemove(s.owner, cardId, file);
      await setChangeWindow(
        fixtureClient(),
        (await lastOf(cardId, 'ATTACHMENT_REMOVED')).id,
        window,
      );

      expectError(await remove(s.owner, file, held), 'STALE_FINAL', 409);

      expect(await receiptOf(held.operationId)).toEqual({
        status: 'REJECTED',
        outcomeCode: 'STALE_FINAL',
      });
      await expectNoCase(cardId);
    },
  );

  it('a finalization against a settled finalization of the same attempt: STALE_FINAL', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee, cardId);
    const base = await versionOf(cardId);
    const held = await finalizeBody(s.assignee, cardId, attemptId, base);
    expect(
      (await finalize(s.assignee, cardId, await finalizeBody(s.assignee, cardId, attemptId, base)))
        .status,
    ).toBe(200);
    await setChangeWindow(fixtureClient(), (await lastOf(cardId, 'ATTACHMENT_ADDED')).id, {
      finality: 'FINAL',
    });

    expectError(await finalize(s.assignee, cardId, held), 'STALE_FINAL', 409);
    await expectNoCase(cardId);
  });
});

describe('the freeze: file commands wait while a case is open', () => {
  it('refuses a finalization that would apply with CARD_UNDER_CASE, stored, and keeps the attempt', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee, cardId);
    await insertDisputeCase(fixtureClient(), { cardId });
    const sent = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));

    expectError(await finalize(s.assignee, cardId, sent), 'CARD_UNDER_CASE', 409);

    expect(await receiptOf(sent.operationId)).toEqual({
      status: 'REJECTED',
      outcomeCode: 'CARD_UNDER_CASE',
    });
    expect(await activeFiles(cardId)).toBe(0);
    await expect(
      appGet(StorageService).head(temporaryKey(cardId, attemptId)),
    ).resolves.toBeDefined();
  });

  it('refuses a removal that would apply with CARD_UNDER_CASE, stored', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await insertDisputeCase(fixtureClient(), { cardId });
    const sent = await removeBody(s.owner, cardId, await versionOf(cardId));

    expectError(await remove(s.owner, file, sent), 'CARD_UNDER_CASE', 409);

    expect(await receiptOf(sent.operationId)).toEqual({
      status: 'REJECTED',
      outcomeCode: 'CARD_UNDER_CASE',
    });
    expect(await activeFiles(cardId)).toBe(1);
  });

  it('a conflicting command still joins the open case instead of being frozen', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const held = await removeBody(s.owner, cardId, await versionOf(cardId));
    await applyRemove(s.owner, cardId, file);
    const made = await insertDisputeCase(fixtureClient(), { cardId });

    const data = expectRecorded(await remove(s.owner, file, held));

    expect(data.caseId).toBe(made.caseId);
    expect(await casesOf(cardId)).toEqual([expect.objectContaining({ revision: 1 })]);
  });

  // The freeze is judged before the applicability checks: with a case open, a command that the
  // status would refuse (ATTACHMENTS_LOCKED) answers CARD_UNDER_CASE.
  it('answers CARD_UNDER_CASE before the status refusal when a case is open', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const attemptId = await storedAttempt(s.assignee, cardId);
    await step(s.assignee, cardId, 'start');
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });
    await insertDisputeCase(fixtureClient(), { cardId });
    const version = await versionOf(cardId);

    expectError(
      await remove(s.owner, file, await removeBody(s.owner, cardId, version)),
      'CARD_UNDER_CASE',
      409,
    );
    expectError(
      await finalize(
        s.assignee,
        cardId,
        await finalizeBody(s.assignee, cardId, attemptId, version),
      ),
      'CARD_UNDER_CASE',
      409,
    );
  });

  // The freeze is judged before the refusals the command's own rules make, and after authority.
  it('answers CARD_UNDER_CASE before a refusal of its own when a case is open', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await applyRemove(s.owner, cardId, file);
    await insertDisputeCase(fixtureClient(), { cardId });
    const sent = await removeBody(s.owner, cardId, await versionOf(cardId));

    expectError(await remove(s.owner, file, sent), 'CARD_UNDER_CASE', 409);

    const full = await newCard(s);
    for (let index = 0; index < 5; index += 1) {
      await insertAttachment(fixtureClient(), { cardId: full });
    }
    const attemptId = await storedAttempt(s.assignee, full);
    await insertDisputeCase(fixtureClient(), { cardId: full });
    const capped = await finalizeBody(s.assignee, full, attemptId, await versionOf(full));
    expectError(await finalize(s.assignee, full, capped), 'CARD_UNDER_CASE', 409);
  });

  // A view older than the case: the refusal its own rule makes at that base waits behind the freeze.
  it('answers CARD_UNDER_CASE before a refusal at its base when its view is older than the case', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    for (let index = 0; index < 5; index += 1) {
      await insertAttachment(fixtureClient(), { cardId });
    }
    const attemptId = await storedAttempt(s.assignee, cardId);
    await step(s.assignee, cardId, 'start');
    const held = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));
    await step(s.assignee, cardId, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });
    await insertDisputeCase(fixtureClient(), { cardId });

    expectError(await finalize(s.assignee, cardId, held), 'CARD_UNDER_CASE', 409);
  });

  it('answers CARD_UNDER_CASE to a finalization of an attempt that cannot be used, when a case is open', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const attemptId = await storedAttempt(s.assignee, cardId, new Date(Date.now() - 1000));
    await insertDisputeCase(fixtureClient(), { cardId });
    const sent = await finalizeBody(s.assignee, cardId, attemptId, await versionOf(cardId));

    expectError(await finalize(s.assignee, cardId, sent), 'CARD_UNDER_CASE', 409);
  });

  it('answers FORBIDDEN, not CARD_UNDER_CASE, to a caller who may not act, when a case is open', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await insertDisputeCase(fixtureClient(), { cardId });
    const sent = await removeBody(s.reviewer, cardId, await versionOf(cardId));

    expectError(await remove(s.reviewer, file, sent), 'FORBIDDEN', 403);
  });

  it('a command refused on its own with no case open is judged by its own rule: ATTACHMENT_NOT_ACTIVE', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    await applyRemove(s.owner, cardId, file);
    const sent = await removeBody(s.owner, cardId, await versionOf(cardId));

    expectError(await remove(s.owner, file, sent), 'ATTACHMENT_NOT_ACTIVE', 409);
    await expectNoCase(cardId);
  });
});

describe('what leaves the database', () => {
  it('logs IDs and codes only, and stores no name or text in a receipt', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const file = await addFile(s.assignee, cardId);
    const held = await removeBody(s.owner, cardId, await versionOf(cardId));
    await applyRemove(s.owner, cardId, file);
    const mark = logMark();

    expectRecorded(await remove(s.owner, file, held));

    expect(logged('card.command', mark)).toMatchObject([
      {
        command: 'attachment.remove',
        status: 'DISPUTE_RECORDED',
        code: 'DISPUTE_RECORDED',
        cardId,
        operationId: held.operationId,
      },
    ]);
    const stored = await testDb().prisma.$queryRaw<{ found: number }[]>`
      SELECT count(*)::integer AS found FROM operation_receipts
       WHERE result_ref::text LIKE '%file-%' OR result_ref::text LIKE '%Notes%'`;
    expect(stored[0]?.found).toBe(0);
  });
});

it('no recorded secret reached a log line', () => {
  expectNoSecretLogged();
});
