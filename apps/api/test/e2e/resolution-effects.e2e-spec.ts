// A decision that corrects a change (FR-30, System Design §4.5; AC-42, AC-44), on real
// PostgreSQL: GRANT_CORRECTION reverts the challenged change to the values the history holds from
// before it, as one RESOLUTION_APPLIED change that has no dispute window, for every kind of change
// that can be reverted. The cards go through the real commands, the cases through the real routes.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  type Actor,
  claimCase,
  createCard,
  expectOk,
  manualDispute,
  post,
  previewCase,
  readyToResolve,
  resolveCase,
} from '../support/case-scene';
import {
  bodyFor,
  dataOf,
  deletionScene,
  type DeletionScene,
  disputeTheRequest,
  preparedCard,
  requestDeletion,
  requestOf,
  versionOf,
} from '../support/deletion-scene';
import { insertAttachment } from '../support/fixtures';
import {
  as,
  expectError,
  expectRecorded,
  fixtureClient,
  recordSecret,
  setupGovernanceApp,
  testDb,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

let s: DeletionScene;
beforeAll(async () => {
  s = await deletionScene();
});

const patch = (actor: Actor, path: string, body: object) => as(actor.token).patch(path).send(body);

type Step =
  'start' | 'submit' | 'complete' | 'begin-review' | 'request-revision' | 'approve' | 'cancel';

/** Who sends each workflow command, and the text it needs (FR-16, FR-18, FR-19, FR-32). */
async function step(scene: DeletionScene, cardId: string, command: Step): Promise<void> {
  const actor: Actor =
    command === 'start' || command === 'submit' || command === 'complete'
      ? scene.assignee
      : command === 'cancel'
        ? scene.owner
        : scene.reviewer;
  const text =
    command === 'submit' || command === 'complete'
      ? { workSummary: recordSecret(`Summary ${uuidv7()}`) }
      : command === 'request-revision' || command === 'cancel'
        ? { reason: recordSecret(`Reason ${uuidv7()}`) }
        : {};
  expectOk(await post(actor, `/cards/${cardId}/${command}`, await bodyFor(actor, cardId, text)));
}

interface CardRow {
  readonly status: string;
  readonly revisionRequested: boolean;
  readonly completedAt: Date | null;
  readonly outcomeChangeId: string | null;
  readonly version: number;
  readonly position: number;
  readonly title: string;
  readonly priority: string;
  readonly assigneeUserId: string;
  readonly boardId: string;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<CardRow[]>`
    SELECT status::text AS status, revision_requested AS "revisionRequested",
           effective_completed_at AS "completedAt", outcome_change_id AS "outcomeChangeId",
           version::integer AS version, column_position AS position, title,
           priority::text AS priority, assignee_user_id AS "assigneeUserId",
           board_id AS "boardId"
      FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

/** The latest change of a type on the card. */
async function changeIdOf(cardId: string, type: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = ${type}::card_change_type
     ORDER BY sequence DESC LIMIT 1`;
  if (row === undefined) throw new Error(`The card has no ${type} change.`);
  return row.id;
}

interface ChangeRow {
  readonly type: string;
  readonly finality: string;
  readonly supersededBy: string | null;
  readonly closesAt: Date | null;
  readonly decisionId: string | null;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly baseVersion: number;
  readonly resultingVersion: number;
  readonly attachmentId: string | null;
}

async function changeRow(changeId: string): Promise<ChangeRow> {
  const [row] = await testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT change_type::text AS type, finality::text AS finality,
           superseded_by_change_id AS "supersededBy", dispute_closes_at AS "closesAt",
           decision_id AS "decisionId", from_status::text AS "fromStatus",
           to_status::text AS "toStatus", base_card_version::integer AS "baseVersion",
           resulting_card_version::integer AS "resultingVersion", attachment_id AS "attachmentId"
      FROM card_changes WHERE id = ${changeId}::uuid`;
  if (row === undefined) throw new Error('No such change.');
  return row;
}

/** The outcome row of an objection: the change its decision wrote, if any. */
async function resultingOf(objectionId: string): Promise<string | null> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string | null }[]>`
    SELECT resulting_change_id AS id FROM dispute_objection_outcomes
     WHERE objection_id = ${objectionId}::uuid`;
  if (row === undefined) throw new Error('The objection has no outcome.');
  return row.id;
}

const boardRevisionOf = async (boardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision);
};

/** Every column of the board holds the positions 0..n-1, whatever moved (FR-39). */
async function expectDenseColumns(boardId: string): Promise<void> {
  const rows = await testDb().prisma.$queryRaw<{ status: string; positions: number[] }[]>`
    SELECT status::text AS status, array_agg(column_position ORDER BY column_position) AS positions
      FROM cards WHERE board_id = ${boardId}::uuid GROUP BY status`;
  for (const { positions } of rows) {
    expect(positions).toEqual(positions.map((_, index) => index));
  }
}

interface Granted {
  readonly caseId: string;
  readonly objectionId: string;
  readonly resultingChangeId: string;
}

/**
 * A manual dispute of the change by `who`, claimed by the scene's owner, then a decision that
 * grants it. Returns the objection and the change the decision wrote.
 */
async function grant(
  scene: DeletionScene,
  cardId: string,
  targetChangeId: string,
  who: Actor = scene.assignee,
): Promise<Granted> {
  const { caseId, objectionId } = await manualDispute(who, cardId, targetChangeId);
  await claimCase(scene.owner, caseId);
  const outcomes = [{ objectionId, outcome: 'GRANT_CORRECTION' }];
  const { body } = await readyToResolve(scene.owner, caseId, outcomes);
  expectOk(await resolveCase(scene.owner, caseId, body));
  const resultingChangeId = await resultingOf(objectionId);
  if (resultingChangeId === null) throw new Error('A grant wrote no change.');
  return { caseId, objectionId, resultingChangeId };
}

const COMMANDS_TO: Record<string, Step[]> = {
  STARTED: ['start'],
  SUBMITTED: ['start', 'submit'],
  REVIEW_STARTED: ['start', 'submit', 'begin-review'],
  REVISION_REQUESTED: ['start', 'submit', 'begin-review', 'request-revision'],
  CANCELLED: ['start', 'cancel'],
  APPROVED: ['start', 'submit', 'begin-review', 'approve'],
};

describe('a granted correction reverts a status change', () => {
  it.each([
    ['STARTED', 'TO_DO', false],
    ['SUBMITTED', 'IN_PROGRESS', false],
    ['REVIEW_STARTED', 'AWAITING_REVIEW', false],
    ['REVISION_REQUESTED', 'IN_REVIEW', false],
    ['CANCELLED', 'IN_PROGRESS', false],
    ['APPROVED', 'IN_PROGRESS', true],
  ])(
    'the %s change goes back to %s, the revision indicator %s, at the end of the column',
    async (type, status, revisionRequested) => {
      const cardId = await createCard(s);
      for (const command of COMMANDS_TO[type] ?? []) await step(s, cardId, command);
      const before = await cardRow(cardId);
      const target = await changeIdOf(cardId, type);

      const { resultingChangeId } = await grant(s, cardId, target);

      const after = await cardRow(cardId);
      expect(after).toMatchObject({ status, revisionRequested, outcomeChangeId: null });
      expect(after.completedAt).toBeNull();
      expect(after.version).toBe(before.version + 1);
      const [last] = await testDb().prisma.$queryRaw<{ position: number }[]>`
        SELECT max(column_position) AS position FROM cards
         WHERE board_id = ${after.boardId}::uuid AND status = ${status}::card_status`;
      expect(after.position).toBe(last?.position);
      await expectDenseColumns(after.boardId);
      expect(await changeRow(target)).toMatchObject({
        finality: 'SUPERSEDED',
        supersededBy: resultingChangeId,
      });
      expect(await changeRow(resultingChangeId)).toMatchObject({
        type: 'RESOLUTION_APPLIED',
        toStatus: status,
      });
    },
  );

  it('closes the gap a reverted card leaves in the column it goes back from', async () => {
    const first = await createCard(s);
    await step(s, first, 'start');
    const second = await createCard(s);
    await step(s, second, 'start');
    const before = await cardRow(second);
    await grant(s, first, await changeIdOf(first, 'STARTED'));

    const after = await cardRow(second);
    expect(after.position).toBe(before.position - 1);
    await expectDenseColumns(after.boardId);
  });

  it('keeps the first start of a card whose start is reverted', async () => {
    const cardId = await createCard(s);
    await step(s, cardId, 'start');
    const [started] = await testDb().prisma.$queryRaw<{ at: Date }[]>`
      SELECT first_started_at AS at FROM cards WHERE id = ${cardId}::uuid`;
    await grant(s, cardId, await changeIdOf(cardId, 'STARTED'));
    const [kept] = await testDb().prisma.$queryRaw<{ at: Date }[]>`
      SELECT first_started_at AS at FROM cards WHERE id = ${cardId}::uuid`;
    expect(started?.at).not.toBeNull();
    expect(kept?.at).toEqual(started?.at);
  });
});

describe('the resolution change (FR-30, AC-42)', () => {
  it('is a RESOLUTION_APPLIED change with the decision, no window and no anchor job, and the history keeps everything', async () => {
    const cardId = await createCard(s);
    await step(s, cardId, 'start');
    const before = await cardRow(cardId);
    const target = await changeIdOf(cardId, 'STARTED');
    const { caseId, objectionId } = await manualDispute(s.assignee, cardId, target);
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    const boardBefore = await boardRevisionOf(before.boardId);
    const changesBefore = await testDb().prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM card_changes WHERE card_id = ${cardId}::uuid`;
    expectOk(await resolveCase(s.owner, caseId, body));

    const resulting = await resultingOf(objectionId);
    const [decision] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM dispute_decisions WHERE case_id = ${caseId}::uuid`;
    expect(await changeRow(resulting ?? '')).toEqual({
      type: 'RESOLUTION_APPLIED',
      finality: 'NOT_APPLICABLE',
      supersededBy: null,
      closesAt: null,
      decisionId: decision?.id,
      fromStatus: 'IN_PROGRESS',
      toStatus: 'TO_DO',
      baseVersion: before.version,
      resultingVersion: before.version + 1,
      attachmentId: null,
    });
    expect(await boardRevisionOf(before.boardId)).toBe(boardBefore + 1);
    const anchors = await testDb().prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM jobs
       WHERE type = 'VERIFY_CHANGE_ANCHOR'::job_type AND payload ->> 'changeId' = ${resulting}`;
    expect(Number(anchors[0]?.n)).toBe(0);
    // The history keeps the replaced change and adds the resolution (AC-42).
    const changesAfter = await testDb().prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM card_changes WHERE card_id = ${cardId}::uuid`;
    expect(Number(changesAfter[0]?.n)).toBe(Number(changesBefore[0]?.n) + 1);
    const history = await as(s.owner.token).get(`/cards/${cardId}/changes`).query({ limit: '50' });
    const items = (expectOk(history).body as { data: { changeType: string }[] }).data;
    expect(items.map((item) => item.changeType)).toEqual(
      expect.arrayContaining(['STARTED', 'RESOLUTION_APPLIED']),
    );
  });

  it('tells the preview what it will write, and a confirmation of a changed impact is stale', async () => {
    const cardId = await createCard(s);
    await step(s, cardId, 'start');
    const target = await changeIdOf(cardId, 'STARTED');
    const { caseId, objectionId } = await manualDispute(s.assignee, cardId, target);
    await claimCase(s.owner, caseId);
    const { body, preview } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expect(preview.impact).toEqual({
      outcomes: [
        {
          objectionId,
          outcome: 'GRANT_CORRECTION',
          targetChangeId: target,
          resultingChange: {
            changeType: 'RESOLUTION_APPLIED',
            effects: [{ element: 'STATUS', to: 'TO_DO' }],
          },
          supersedes: [],
        },
      ],
    });
    const tampered = {
      ...body,
      confirmedImpact: {
        outcomes: [
          {
            ...(body.confirmedImpact as { outcomes: object[] }).outcomes[0],
            supersedes: [uuidv7()],
          },
        ],
      },
    };
    expectError(
      await resolveCase(s.owner, caseId, { ...tampered, operationId: uuidv7() }),
      'PREVIEW_STALE',
      409,
    );
    expect((await cardRow(cardId)).status).toBe('IN_PROGRESS');
    expectOk(await resolveCase(s.owner, caseId, body));
  });
});

describe('AC-44: an overturned approval', () => {
  it('goes back for rework, and the next approval gets its own instant', async () => {
    const cardId = await createCard(s);
    for (const command of COMMANDS_TO.APPROVED ?? []) await step(s, cardId, command);
    const first = await cardRow(cardId);
    expect(first.status).toBe('DONE');
    await grant(s, cardId, await changeIdOf(cardId, 'APPROVED'));

    const reworked = await cardRow(cardId);
    expect(reworked).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
    expect(reworked.completedAt).toBeNull();
    for (const command of ['submit', 'begin-review', 'approve'] as const) {
      await step(s, cardId, command);
    }
    const second = await cardRow(cardId);
    expect(second.status).toBe('DONE');
    expect(second.completedAt?.getTime()).toBeGreaterThan(first.completedAt?.getTime() ?? 0);
  });

  it('keeps its original instant when the approval is upheld', async () => {
    const cardId = await createCard(s);
    for (const command of COMMANDS_TO.APPROVED ?? []) await step(s, cardId, command);
    const before = await cardRow(cardId);
    const { caseId, objectionId } = await manualDispute(
      s.assignee,
      cardId,
      await changeIdOf(cardId, 'APPROVED'),
    );
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'PRESERVE_SAVED' },
    ]);
    expectOk(await resolveCase(s.owner, caseId, body));
    const after = await cardRow(cardId);
    expect(after.completedAt).toEqual(before.completedAt);
    expect(after).toMatchObject({ status: 'DONE', outcomeChangeId: before.outcomeChangeId });
    expect(after.version).toBe(before.version);
  });
});

describe('a granted correction reverts a metadata edit', () => {
  it('restores the values from before it, for the fields it changed only', async () => {
    const cardId = await createCard(s);
    const original = await cardRow(cardId);
    expectOk(
      await patch(
        s.owner,
        `/cards/${cardId}`,
        await bodyFor(s.owner, cardId, {
          title: recordSecret(`Edited ${uuidv7()}`),
          priority: 'HIGH',
        }),
      ),
    );
    expectOk(
      await patch(
        s.owner,
        `/cards/${cardId}`,
        await bodyFor(s.owner, cardId, {
          description: recordSecret(`Described ${uuidv7()}`),
        }),
      ),
    );
    const target = await changeIdOf(cardId, 'METADATA_EDITED');
    // The latest edit only touched the description: the title and the priority stay edited.
    await grant(s, cardId, target);
    const after = await cardRow(cardId);
    expect(after.title).not.toBe(original.title);
    expect(after.priority).toBe('HIGH');
    const [description] = await testDb().prisma.$queryRaw<{ description: string | null }[]>`
      SELECT description FROM cards WHERE id = ${cardId}::uuid`;
    expect(description?.description).toBeNull();
  });

  it('restores the title and the priority of the edit that changed them', async () => {
    const cardId = await createCard(s);
    const original = await cardRow(cardId);
    expectOk(
      await patch(
        s.owner,
        `/cards/${cardId}`,
        await bodyFor(s.owner, cardId, {
          title: recordSecret(`Edited ${uuidv7()}`),
          priority: 'HIGH',
        }),
      ),
    );
    await grant(s, cardId, await changeIdOf(cardId, 'METADATA_EDITED'));
    const after = await cardRow(cardId);
    expect(after.title).toBe(original.title);
    expect(after.priority).toBe(original.priority);
  });
});

describe('a granted correction reverts an assignment replacement', () => {
  const setMembership = (episodeId: string, status: 'ACTIVE' | 'DEACTIVATED') =>
    fixtureClient().query(
      `UPDATE workspace_memberships
          SET status = $2::membership_status,
              deactivated_at = CASE WHEN $2 = 'DEACTIVATED' THEN now() ELSE NULL END
        WHERE id = $1`,
      [episodeId, status],
    );

  it('returns the card to the previous holder only while that person is valid for the role', async () => {
    // Its own scene: the previous holder's membership changes.
    const a = await deletionScene();
    const cardId = await createCard(a);
    await setMembership(a.assignee.workspaceEpisodeId ?? '', 'DEACTIVATED');
    expectOk(
      await post(
        a.owner,
        `/cards/${cardId}/replace-assignment`,
        await bodyFor(a.owner, cardId, { role: 'ASSIGNEE', newUserId: a.otherOwner.userId }),
      ),
    );
    const target = await changeIdOf(cardId, 'ASSIGNMENT_REPLACED');
    const { caseId, objectionId } = await manualDispute(a.otherOwner, cardId, target);
    await claimCase(a.owner, caseId);
    const outcomes = [{ objectionId, outcome: 'GRANT_CORRECTION' }];

    // Still deactivated: the restored holder is not valid (FR-20), so the correction cannot apply.
    const refused = await previewCase(a.owner, caseId, outcomes);
    expectError(refused, 'RESOLUTION_NOT_APPLICABLE', 409);
    expect((await cardRow(cardId)).assigneeUserId).toBe(a.otherOwner.userId);

    await setMembership(a.assignee.workspaceEpisodeId ?? '', 'ACTIVE');
    const { body } = await readyToResolve(a.owner, caseId, outcomes);
    expectOk(await resolveCase(a.owner, caseId, body));
    expect((await cardRow(cardId)).assigneeUserId).toBe(a.assignee.userId);
    expect(await changeRow(target)).toMatchObject({ finality: 'SUPERSEDED' });
  });
});

describe('a granted correction on a deletion request (FR-33)', () => {
  const jobKeys = (cardId: string) =>
    testDb().prisma.$queryRaw<{ key: string }[]>`
      SELECT idempotency_key AS key FROM jobs
       WHERE type = 'FINALIZE_CHANGE_WINDOW'::job_type AND payload ->> 'cardId' = ${cardId}`;

  it('rejects the request and lifts its hold, and queues no finalizer for it', async () => {
    const cardId = await createCard(s);
    expectOk(await requestDeletion(s, cardId));
    const { changeId } = await requestOf(cardId);
    const { caseId, objectionId } = expectRecorded(await disputeTheRequest(s, cardId, changeId));
    await claimCase(s.owner, caseId);
    const { body } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.owner, caseId, body));

    const [request] = await testDb().prisma.$queryRaw<
      { status: string; rejectedBy: string | null; decisionId: string }[]
    >`
      SELECT r.status::text AS status, r.rejected_by_decision_id AS "rejectedBy",
             d.id AS "decisionId"
        FROM card_deletion_requests r, dispute_decisions d
       WHERE r.card_id = ${cardId}::uuid AND d.case_id = ${caseId}::uuid`;
    expect(request?.status).toBe('REJECTED');
    expect(request?.rejectedBy).toBe(request?.decisionId);
    expect(await changeRow(changeId)).toMatchObject({ finality: 'SUPERSEDED' });
    expect((await jobKeys(cardId)).filter((job) => job.key.includes(':case:'))).toEqual([]);
    // The hold is gone: a command that a pending request held answers.
    expectOk(await post(s.assignee, `/cards/${cardId}/start`, await bodyFor(s.assignee, cardId)));
  });
});

describe('a granted correction on a file (FR-22)', () => {
  const fileOf = async (attachmentId: string) => {
    const [row] = await testDb().prisma.$queryRaw<
      { state: string; removedChangeId: string | null }[]
    >`
      SELECT state::text AS state, removed_change_id AS "removedChangeId"
        FROM attachments WHERE id = ${attachmentId}::uuid`;
    if (row === undefined) throw new Error('No such file.');
    return row;
  };
  const cleanupKeys = (cardId: string) =>
    testDb().prisma.$queryRaw<{ key: string }[]>`
      SELECT idempotency_key AS key FROM jobs
       WHERE type = 'CLEAN_RETAINED_FILE'::job_type AND payload ->> 'cardId' = ${cardId}`;

  it('removes an added file again, and queues the cleanup of the copy it retains', async () => {
    const card = await preparedCard(s);
    const added = await changeIdOf(card.cardId, 'ATTACHMENT_ADDED');
    const { caseId, resultingChangeId } = await grant(s, card.cardId, added, s.reviewer);

    expect(await fileOf(card.attachmentId)).toEqual({
      state: 'REMOVED',
      removedChangeId: resultingChangeId,
    });
    // A resolution has no window, so nothing is left to wait for (FR-30).
    // System Design §5.4.3: the key names the closure, so a cleanup run before it cannot block it.
    expect(await cleanupKeys(card.cardId)).toEqual([
      { key: `CLEAN_RETAINED_FILE:${card.attachmentId}:${caseId}` },
    ]);
  });

  it('restores a removed file: active again, the removal pointer cleared, the removal still names it, no cleanup', async () => {
    const card = await preparedCard(s);
    expectOk(
      await post(
        s.assignee,
        `/attachments/${card.attachmentId}/remove`,
        await bodyFor(s.assignee, card.cardId),
      ),
    );
    const removal = await changeIdOf(card.cardId, 'ATTACHMENT_REMOVED');
    await grant(s, card.cardId, removal, s.reviewer);

    expect(await fileOf(card.attachmentId)).toEqual({ state: 'ACTIVE', removedChangeId: null });
    expect(await changeRow(removal)).toMatchObject({
      finality: 'SUPERSEDED',
      attachmentId: card.attachmentId,
    });
    const page = await as(s.owner.token)
      .get(`/cards/${card.cardId}/changes`)
      .query({ limit: '50' });
    const item = (
      expectOk(page).body as {
        data: { id: string; attachment: { id: string; state: string } | null }[];
      }
    ).data.find((change) => change.id === removal);
    expect(item?.attachment).toMatchObject({ id: card.attachmentId, state: 'ACTIVE' });
    expect(await cleanupKeys(card.cardId)).toEqual([]);
  });

  it('restores a file while a slot is free and refuses a sixth active file', async () => {
    const withActive = async (active: number) => {
      const cardId = await createCard(s);
      const removed = await insertAttachment(fixtureClient(), {
        cardId,
        state: 'REMOVED',
        withRemoval: true,
      });
      for (let index = 0; index < active; index += 1) {
        await insertAttachment(fixtureClient(), { cardId });
      }
      const { caseId, objectionId } = await manualDispute(
        s.assignee,
        cardId,
        removed.removedChangeId ?? '',
      );
      await claimCase(s.owner, caseId);
      return { ...removed, caseId, objectionId };
    };

    const room = await withActive(4);
    const outcomes = (objectionId: string) => [{ objectionId, outcome: 'GRANT_CORRECTION' }];
    const { body } = await readyToResolve(s.owner, room.caseId, outcomes(room.objectionId));
    expectOk(await resolveCase(s.owner, room.caseId, body));
    expect((await fileOf(room.attachmentId)).state).toBe('ACTIVE');

    const full = await withActive(5);
    const refused = await previewCase(s.owner, full.caseId, outcomes(full.objectionId));
    expectError(refused, 'RESOLUTION_NOT_APPLICABLE', 409);
    expect((await fileOf(full.attachmentId)).state).toBe('REMOVED');
  });
});

describe('a decision that cannot apply one of its outcomes writes nothing', () => {
  it('answers 409 and leaves the case open, the card and the changes as they were', async () => {
    const cardId = await createCard(s);
    await step(s, cardId, 'start');
    const started = await changeIdOf(cardId, 'STARTED');
    const created = await changeIdOf(cardId, 'CREATED');
    const { caseId, objectionId } = await manualDispute(s.assignee, cardId, started);
    const second = await manualDispute(s.reviewer, cardId, created);
    await claimCase(s.owner, caseId);
    const before = { card: await cardRow(cardId), version: await versionOf(cardId) };

    // A created card can only be preserved: the whole decision is refused.
    const outcomes = [
      { objectionId, outcome: 'GRANT_CORRECTION' },
      { objectionId: second.objectionId, outcome: 'GRANT_CORRECTION' },
    ];
    expectError(await previewCase(s.owner, caseId, outcomes), 'RESOLUTION_NOT_APPLICABLE', 409);
    const { body } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
      { objectionId: second.objectionId, outcome: 'PRESERVE_SAVED' },
    ]);
    expectError(
      await resolveCase(s.owner, caseId, { ...body, operationId: uuidv7(), outcomes }),
      'RESOLUTION_NOT_APPLICABLE',
      409,
    );

    expect(await cardRow(cardId)).toEqual(before.card);
    const [open] = await testDb().prisma.$queryRaw<{ status: string; decisions: bigint }[]>`
      SELECT c.status::text AS status,
             (SELECT count(*) FROM dispute_decisions WHERE case_id = c.id) AS decisions
        FROM dispute_cases c WHERE c.id = ${caseId}::uuid`;
    expect(open?.status).toBe('OPEN');
    expect(Number(open?.decisions)).toBe(0);
    expect((await changeRow(started)).finality).toBe('UNDER_CASE');
  });
});

describe('the revision indicator goes back to what the history held before the change', () => {
  const reviewed = ['start', 'submit', 'begin-review', 'request-revision'] as const;

  it('keeps it on when a resubmission after a requested revision is reverted', async () => {
    const cardId = await createCard(s);
    for (const command of reviewed) await step(s, cardId, command);
    await step(s, cardId, 'submit');
    expect((await cardRow(cardId)).revisionRequested).toBe(false);

    await grant(s, cardId, await changeIdOf(cardId, 'SUBMITTED'));

    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
  });

  it('leaves a card that was never started never started when its cancellation is reverted', async () => {
    const cardId = await createCard(s);
    await step(s, cardId, 'cancel');

    await grant(s, cardId, await changeIdOf(cardId, 'CANCELLED'));

    const [row] = await testDb().prisma.$queryRaw<{ status: string; startedAt: Date | null }[]>`
      SELECT status::text AS status, first_started_at AS "startedAt"
        FROM cards WHERE id = ${cardId}::uuid`;
    expect(row).toEqual({ status: 'TO_DO', startedAt: null });
  });

  it('keeps it on when a cancellation of a card that was sent back is reverted', async () => {
    const cardId = await createCard(s);
    for (const command of reviewed) await step(s, cardId, command);
    await step(s, cardId, 'cancel');

    await grant(s, cardId, await changeIdOf(cardId, 'CANCELLED'));

    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
  });

  it('keeps it on through two corrections of resubmissions, one case after the other', async () => {
    const cardId = await createCard(s);
    for (const command of reviewed) await step(s, cardId, command);
    for (let round = 0; round < 2; round += 1) {
      await step(s, cardId, 'submit');
      await grant(s, cardId, await changeIdOf(cardId, 'SUBMITTED'));
      expect(await cardRow(cardId)).toMatchObject({
        status: 'IN_PROGRESS',
        revisionRequested: true,
      });
    }
  });

  it('keeps it on through two corrections of cancellations, one case after the other', async () => {
    const cardId = await createCard(s);
    for (const command of reviewed) await step(s, cardId, command);
    for (let round = 0; round < 2; round += 1) {
      await step(s, cardId, 'cancel');
      await grant(s, cardId, await changeIdOf(cardId, 'CANCELLED'));
      expect(await cardRow(cardId)).toMatchObject({
        status: 'IN_PROGRESS',
        revisionRequested: true,
      });
    }
  });

  it('puts an overturned completion back for rework, with no completion instant', async () => {
    const scene = await deletionScene();
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      scene.workspaceId,
    ]);
    // Without review a card has no reviewer.
    const created = await post(scene.owner, `/boards/${scene.boardId}/cards`, {
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: scene.assignee.userId,
    });
    const cardId = dataOf(expectOk(created)).cardId as string;
    await step(scene, cardId, 'start');
    await step(scene, cardId, 'complete');
    expect((await cardRow(cardId)).status).toBe('DONE');

    await grant(scene, cardId, await changeIdOf(cardId, 'COMPLETED'));

    const after = await cardRow(cardId);
    expect(after).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
    expect(after.completedAt).toBeNull();
    expect(after.outcomeChangeId).toBeNull();
  });
});
