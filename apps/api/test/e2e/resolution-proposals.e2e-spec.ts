// A decision that selects a competing proposal (FR-30, System Design §4.5): the challenged change
// is reverted and the command the proposer sent is run on the result, under the command's own
// rules, as one RESOLUTION_APPLIED change. The proposal is stored input, so a proposal that no
// longer passes, or that was never well formed, is a refusal and writes nothing. The cards go
// through the real commands, the cases through the real routes.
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
  versionOf,
} from '../support/deletion-scene';
import { setChangeWindow } from '../support/fixtures';
import {
  as,
  expectError,
  expectRecorded,
  fixtureClient,
  recordSecret,
  setupGovernanceApp,
  testDb,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

let s: DeletionScene;
beforeAll(async () => {
  s = await deletionScene();
});

type Command =
  'start' | 'submit' | 'complete' | 'begin-review' | 'request-revision' | 'approve' | 'cancel';

const textFor = (command: string): Record<string, string> =>
  command === 'submit' || command === 'complete'
    ? { workSummary: recordSecret(`Summary ${uuidv7()}`) }
    : command === 'request-revision' || command === 'cancel'
      ? { reason: recordSecret(`Reason ${uuidv7()}`) }
      : {};

const actorOf = (scene: DeletionScene, command: Command): Actor =>
  command === 'start' || command === 'submit' || command === 'complete'
    ? scene.assignee
    : command === 'cancel'
      ? scene.owner
      : scene.reviewer;

/** A command in its natural place, from the card's current version. */
async function run(scene: DeletionScene, cardId: string, command: Command): Promise<void> {
  const actor = actorOf(scene, command);
  const body = await bodyFor(actor, cardId, textFor(command));
  expectOk(await post(actor, `/cards/${cardId}/${command}`, body));
}

/**
 * A command that conflicts: `proposer` sends it from `base`, a version that an earlier change has
 * moved past, so it becomes an objection of the card's case (System Design §4.8.2).
 */
async function propose(
  proposer: Actor,
  cardId: string,
  base: number,
  route: string,
  fields: Record<string, unknown>,
  verb: 'post' | 'patch' = 'post',
): Promise<{ caseId: string; objectionId: string }> {
  const body = await bodyFor(proposer, cardId, fields, base);
  const response = await as(proposer.token)[verb](`/cards/${cardId}${route}`).send(body);
  return expectRecorded(response);
}

interface CardRow {
  readonly status: string;
  readonly revisionRequested: boolean;
  readonly completedAt: Date | null;
  readonly firstStartedAt: Date | null;
  readonly outcomeChangeId: string | null;
  readonly version: number;
  readonly title: string;
  readonly description: string | null;
  readonly priority: string;
  readonly assigneeUserId: string;
  readonly boardId: string;
}

async function cardRow(cardId: string): Promise<CardRow> {
  const [row] = await testDb().prisma.$queryRaw<CardRow[]>`
    SELECT status::text AS status, revision_requested AS "revisionRequested",
           effective_completed_at AS "completedAt", first_started_at AS "firstStartedAt",
           outcome_change_id AS "outcomeChangeId",
           version::integer AS version, title, description, priority::text AS priority,
           assignee_user_id AS "assigneeUserId", board_id AS "boardId"
      FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('No such card.');
  return row;
}

async function changeIdOf(cardId: string, type: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = ${type}::card_change_type
     ORDER BY sequence ASC LIMIT 1`;
  if (row === undefined) throw new Error(`The card has no ${type} change.`);
  return row.id;
}

interface ChangeRow {
  readonly id: string;
  readonly finality: string;
  readonly supersededBy: string | null;
  readonly closesAt: Date | null;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
}

const resolutionsOf = (cardId: string): Promise<ChangeRow[]> =>
  testDb().prisma.$queryRaw<ChangeRow[]>`
    SELECT id, finality::text AS finality, superseded_by_change_id AS "supersededBy",
           dispute_closes_at AS "closesAt", from_status::text AS "fromStatus",
           to_status::text AS "toStatus"
      FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = 'RESOLUTION_APPLIED'
     ORDER BY sequence`;

async function finalityOf(
  changeId: string,
): Promise<{ finality: string; supersededBy: string | null }> {
  const [row] = await testDb().prisma.$queryRaw<
    { finality: string; supersededBy: string | null }[]
  >`
    SELECT finality::text AS finality, superseded_by_change_id AS "supersededBy"
      FROM card_changes WHERE id = ${changeId}::uuid`;
  if (row === undefined) throw new Error('No such change.');
  return row;
}

const select = (objectionId: string) => ({ objectionId, outcome: 'SELECT_PROPOSAL' });

/** The scene's owner claims the case and confirms the selection; the preview and the case ID. */
async function decide(
  scene: DeletionScene,
  caseId: string,
  outcomes: object[],
): Promise<{ preview: Record<string, unknown> }> {
  await claimCase(scene.owner, caseId);
  const { body, preview } = await readyToResolve(scene.owner, caseId, outcomes);
  expectOk(await resolveCase(scene.owner, caseId, body));
  return { preview };
}

const effectsOf = (preview: Record<string, unknown>): { element: string; to: string | null }[] =>
  (
    preview.impact as {
      outcomes: { resultingChange: { effects: { element: string; to: string | null }[] } | null }[];
    }
  ).outcomes[0]?.resultingChange?.effects ?? [];

const decisionsOf = async (caseId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::integer AS n FROM dispute_decisions WHERE case_id = ${caseId}::uuid`;
  return row?.n ?? 0;
};

async function expectDenseColumns(boardId: string): Promise<void> {
  const rows = await testDb().prisma.$queryRaw<{ positions: number[] }[]>`
    SELECT array_agg(column_position ORDER BY column_position) AS positions
      FROM cards WHERE board_id = ${boardId}::uuid GROUP BY status`;
  for (const { positions } of rows) expect(positions).toEqual(positions.map((_, i) => i));
}

const boardRevisionOf = async (boardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision);
};

/** A card taken through `path`, then cancelled by the owner: the change the proposal conflicts with. */
async function cancelledAfter(scene: DeletionScene, path: Command[]) {
  const cardId = await createCard(scene);
  for (const command of path) await run(scene, cardId, command);
  const base = await versionOf(cardId);
  await run(scene, cardId, 'cancel');
  return { cardId, base };
}

describe('selecting a proposal runs its command on the card the revert leaves', () => {
  it.each([
    ['start', [], 'assignee', 'IN_PROGRESS', false],
    ['submit', ['start'], 'assignee', 'AWAITING_REVIEW', false],
    ['begin-review', ['start', 'submit'], 'reviewer', 'IN_REVIEW', false],
    ['request-revision', ['start', 'submit', 'begin-review'], 'reviewer', 'IN_PROGRESS', true],
    ['approve', ['start', 'submit', 'begin-review'], 'reviewer', 'DONE', false],
  ] as const)(
    'the %s of the proposal leaves the card in %s after the cancellation is reverted',
    async (command, path, who, status, revisionRequested) => {
      const { cardId, base } = await cancelledAfter(s, [...path]);
      const proposer = who === 'assignee' ? s.assignee : s.reviewer;
      const { caseId, objectionId } = await propose(
        proposer,
        cardId,
        base,
        `/${command}`,
        textFor(command),
      );
      const cancelled = await changeIdOf(cardId, 'CANCELLED');
      const before = await cardRow(cardId);
      const boardBefore = await boardRevisionOf(before.boardId);

      const { preview } = await decide(s, caseId, [select(objectionId)]);

      const after = await cardRow(cardId);
      expect(after).toMatchObject({ status, revisionRequested });
      expect(after.version).toBe(before.version + 1);
      expect(await boardRevisionOf(after.boardId)).toBe(boardBefore + 1);
      const [resolution, ...others] = await resolutionsOf(cardId);
      expect(others).toEqual([]);
      expect(resolution).toMatchObject({
        finality: 'NOT_APPLICABLE',
        closesAt: null,
        fromStatus: 'CANCELLED',
        toStatus: status,
      });
      expect(await finalityOf(cancelled)).toEqual({
        finality: 'SUPERSEDED',
        supersededBy: resolution?.id,
      });
      expect(effectsOf(preview)).toEqual([
        { element: 'STATUS', to: status },
        ...(revisionRequested ? [{ element: 'REVISION_REQUESTED', to: 'true' }] : []),
      ]);
      await expectDenseColumns(after.boardId);
    },
  );

  it('settles a card the proposal approves: its completion instant and its outcome are the resolution', async () => {
    const { cardId, base } = await cancelledAfter(s, ['start', 'submit', 'begin-review']);
    const { caseId, objectionId } = await propose(s.reviewer, cardId, base, '/approve', {});
    await decide(s, caseId, [select(objectionId)]);

    const after = await cardRow(cardId);
    const [resolution] = await resolutionsOf(cardId);
    expect(after.status).toBe('DONE');
    expect(after.completedAt).not.toBeNull();
    expect(after.outcomeChangeId).toBe(resolution?.id);
  });

  it('completes a card without review: the proposal of the assignee finishes it', async () => {
    const scene = await deletionScene();
    await fixtureClient().query('UPDATE workspaces SET review_required = false WHERE id = $1', [
      scene.workspaceId,
    ]);
    const created = await post(scene.owner, `/boards/${scene.boardId}/cards`, {
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: scene.assignee.userId,
    });
    const cardId = dataOf(expectOk(created)).cardId as string;
    await run(scene, cardId, 'start');
    const base = await versionOf(cardId);
    await run(scene, cardId, 'cancel');
    const { caseId, objectionId } = await propose(
      scene.assignee,
      cardId,
      base,
      '/complete',
      textFor('complete'),
    );

    await decide(scene, caseId, [select(objectionId)]);

    const after = await cardRow(cardId);
    const [resolution] = await resolutionsOf(cardId);
    expect(after.status).toBe('DONE');
    expect(after.completedAt).not.toBeNull();
    expect(after.outcomeChangeId).toBe(resolution?.id);
  });

  it('cancels a card whose approval is reverted: the card is not left for rework', async () => {
    const cardId = await createCard(s);
    for (const command of ['start', 'submit', 'begin-review'] as const) {
      await run(s, cardId, command);
    }
    const base = await versionOf(cardId);
    await run(s, cardId, 'approve');
    const { caseId, objectionId } = await propose(
      s.owner,
      cardId,
      base,
      '/cancel',
      textFor('cancel'),
    );

    const { preview } = await decide(s, caseId, [select(objectionId)]);

    const after = await cardRow(cardId);
    const [resolution] = await resolutionsOf(cardId);
    expect(after).toMatchObject({ status: 'CANCELLED', revisionRequested: false });
    expect(after.completedAt).toBeNull();
    expect(after.outcomeChangeId).toBe(resolution?.id);
    expect(effectsOf(preview)).toEqual([{ element: 'STATUS', to: 'CANCELLED' }]);
  });

  it('lets the reviewer request a revision against an approval made from the same review', async () => {
    const cardId = await createCard(s);
    for (const command of ['start', 'submit', 'begin-review'] as const) {
      await run(s, cardId, command);
    }
    const base = await versionOf(cardId);
    await run(s, cardId, 'approve');
    const { caseId, objectionId } = await propose(
      s.reviewer,
      cardId,
      base,
      '/request-revision',
      textFor('request-revision'),
    );

    const { preview } = await decide(s, caseId, [select(objectionId)]);

    const after = await cardRow(cardId);
    const [resolution] = await resolutionsOf(cardId);
    expect(after).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
    expect(after.completedAt).toBeNull();
    expect(after.outcomeChangeId).toBeNull();
    expect(resolution).toMatchObject({ fromStatus: 'DONE', toStatus: 'IN_PROGRESS' });
    expect(effectsOf(preview)).toEqual([
      { element: 'STATUS', to: 'IN_PROGRESS' },
      { element: 'REVISION_REQUESTED', to: 'true' },
    ]);
  });

  it('leaves a card that was never started never started when a selected cancellation runs', async () => {
    const { cardId, base } = await cancelledAfter(s, []);
    const { caseId, objectionId } = await propose(
      s.otherOwner,
      cardId,
      base,
      '/cancel',
      textFor('cancel'),
    );

    await decide(s, caseId, [select(objectionId)]);

    const after = await cardRow(cardId);
    expect(after).toMatchObject({ status: 'CANCELLED' });
    expect(after.firstStartedAt).toBeNull();
    expect(await resolutionsOf(cardId)).toHaveLength(1);
  });

  it('records when the card was first started when the proposal is the start', async () => {
    const cardId = await createCard(s);
    const base = await versionOf(cardId);
    await run(s, cardId, 'cancel');
    expect((await cardRow(cardId)).firstStartedAt).toBeNull();
    const { caseId, objectionId } = await propose(s.assignee, cardId, base, '/start', {});

    await decide(s, caseId, [select(objectionId)]);

    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS' });
    expect((await cardRow(cardId)).firstStartedAt).not.toBeNull();
  });

  it('tells the people of the case only that it was decided, whatever command the proposal ran', async () => {
    const { cardId, base } = await cancelledAfter(s, ['start', 'submit', 'begin-review']);
    const { caseId, objectionId } = await propose(
      s.reviewer,
      cardId,
      base,
      '/request-revision',
      textFor('request-revision'),
    );
    const told = async () =>
      testDb().prisma.$queryRaw<{ id: string; type: string }[]>`
        SELECT id, event_type::text AS type FROM notifications WHERE card_id = ${cardId}::uuid`;
    const before = new Set((await told()).map((row) => row.id));

    await decide(s, caseId, [select(objectionId)]);

    const added = (await told()).filter((row) => !before.has(row.id));
    expect(added.length).toBeGreaterThan(0);
    expect(new Set(added.map((row) => row.type))).toEqual(new Set(['DISPUTE_RESOLVED']));
  });

  it('keeps the revision indicator that a selected proposal wrote when a later correction goes back to it', async () => {
    const { cardId, base } = await cancelledAfter(s, ['start', 'submit', 'begin-review']);
    const { caseId, objectionId } = await propose(
      s.reviewer,
      cardId,
      base,
      '/request-revision',
      textFor('request-revision'),
    );
    await decide(s, caseId, [select(objectionId)]);
    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });

    await run(s, cardId, 'submit');
    expect((await cardRow(cardId)).revisionRequested).toBe(false);
    const { caseId: second, objectionId: manual } = await manualDispute(
      s.assignee,
      cardId,
      (await lastOfType(cardId, 'SUBMITTED')) ?? '',
    );
    await claimCase(s.owner, second);
    const { body } = await readyToResolve(s.owner, second, [
      { objectionId: manual, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.owner, second, body));

    expect(await cardRow(cardId)).toMatchObject({ status: 'IN_PROGRESS', revisionRequested: true });
  });
});

async function lastOfType(cardId: string, type: string): Promise<string | null> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = ${type}::card_change_type
     ORDER BY sequence DESC LIMIT 1`;
  return row?.id ?? null;
}

describe('selecting a proposal that edits fields or replaces a holder', () => {
  it('reverts the challenged edit and writes the proposed fields over the result', async () => {
    const cardId = await createCard(s);
    const base = await versionOf(cardId);
    const original = (await cardRow(cardId)).title;
    const edit = await bodyFor(s.owner, cardId, {
      title: recordSecret(`Edited ${uuidv7()}`),
      description: recordSecret(`Text ${uuidv7()}`),
    });
    expectOk(await as(s.owner.token).patch(`/cards/${cardId}`).send(edit));
    const wanted = recordSecret(`Proposed ${uuidv7()}`);
    const { caseId, objectionId } = await propose(
      s.otherOwner,
      cardId,
      base,
      '',
      { title: wanted, priority: 'HIGH' },
      'patch',
    );

    const { preview } = await decide(s, caseId, [select(objectionId)]);

    // The description goes back to what it was, the title is the proposed one, the priority is new.
    expect(await cardRow(cardId)).toMatchObject({
      title: wanted,
      description: null,
      priority: 'HIGH',
    });
    expect(original).not.toBe(wanted);
    expect(
      effectsOf(preview)
        .map((effect) => effect.element)
        .sort(),
    ).toEqual(['DESCRIPTION', 'PRIORITY', 'TITLE']);
    expect((await resolutionsOf(cardId)).length).toBe(1);
  });

  it('replaces a later change that overwrote a field only the proposal writes', async () => {
    const cardId = await createCard(s);
    const base = await versionOf(cardId);
    const first = await bodyFor(s.owner, cardId, { title: recordSecret(`Edited ${uuidv7()}`) });
    expectOk(await as(s.owner.token).patch(`/cards/${cardId}`).send(first));
    const target = await changeIdOf(cardId, 'METADATA_EDITED');
    const second = await bodyFor(s.owner, cardId, { priority: 'LOW' });
    expectOk(await as(s.owner.token).patch(`/cards/${cardId}`).send(second));
    const later = (await lastOfType(cardId, 'METADATA_EDITED')) ?? '';
    expect(later).not.toBe(target);
    const { caseId, objectionId } = await propose(
      s.otherOwner,
      cardId,
      base,
      '',
      { title: recordSecret(`Proposed ${uuidv7()}`), priority: 'HIGH' },
      'patch',
    );

    const { preview } = await decide(s, caseId, [select(objectionId)]);

    const [resolution] = await resolutionsOf(cardId);
    expect(
      (preview.impact as { outcomes: { supersedes: string[] }[] }).outcomes[0]?.supersedes,
    ).toEqual([later]);
    expect(await finalityOf(later)).toEqual({
      finality: 'SUPERSEDED',
      supersededBy: resolution?.id,
    });
    expect((await cardRow(cardId)).priority).toBe('HIGH');
  });

  it('puts a new holder in the role that was on hold once the cancellation is reverted', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    await run(scene, cardId, 'start');
    // The assignee leaves while the card is in progress, so the role is on hold.
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
      [scene.assignee.workspaceEpisodeId],
    );
    const base = await versionOf(cardId);
    await run(scene, cardId, 'cancel');
    const successor = await workspaceActorIn(
      scene.workspaceId,
      scene.organizationId,
      'workspace member',
    );
    const { caseId, objectionId } = await propose(
      scene.otherOwner,
      cardId,
      base,
      '/replace-assignment',
      { role: 'ASSIGNEE', newUserId: successor.userId },
    );

    const { preview } = await decide(scene, caseId, [select(objectionId)]);

    expect(await cardRow(cardId)).toMatchObject({
      status: 'IN_PROGRESS',
      assigneeUserId: successor.userId,
    });
    expect(effectsOf(preview)).toEqual([
      { element: 'STATUS', to: 'IN_PROGRESS' },
      { element: 'ASSIGNEE', to: successor.userId },
    ]);
  });
});

describe('a proposal that no longer passes, or never did, is refused and writes nothing', () => {
  /** A request for a revision against an approval, which the selection can run (the card was in review). */
  async function revisionAgainstApproval(scene: DeletionScene) {
    const cardId = await createCard(scene);
    for (const command of ['start', 'submit', 'begin-review'] as const) {
      await run(scene, cardId, command);
    }
    const base = await versionOf(cardId);
    await run(scene, cardId, 'approve');
    const proposed = await propose(
      scene.reviewer,
      cardId,
      base,
      '/request-revision',
      textFor('request-revision'),
    );
    return { cardId, ...proposed, start: await changeIdOf(cardId, 'APPROVED') };
  }

  /** A cancellation of a started card by the other owner, against the start. */
  async function cancelProposal(scene: DeletionScene) {
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    await run(scene, cardId, 'start');
    const { caseId, objectionId } = await propose(
      scene.otherOwner,
      cardId,
      base,
      '/cancel',
      textFor('cancel'),
    );
    return { cardId, caseId, objectionId, start: await changeIdOf(cardId, 'STARTED') };
  }

  async function setProposal(objectionId: string, proposal: unknown): Promise<void> {
    await fixtureClient().query(
      'UPDATE dispute_objections SET proposed_command = $1::jsonb WHERE id = $2',
      [JSON.stringify(proposal), objectionId],
    );
  }

  /** The preview and the confirmation both answer 409 on the outcomes, and nothing is written. */
  async function expectRefused(
    scene: DeletionScene,
    found: { cardId: string; caseId: string; objectionId: string; start: string },
    change: () => Promise<void>,
  ): Promise<void> {
    await claimCase(scene.owner, found.caseId);
    const outcomes = [select(found.objectionId)];
    const { body } = await readyToResolve(scene.owner, found.caseId, outcomes);
    const before = await cardRow(found.cardId);
    await change();

    for (const response of [
      await previewCase(scene.owner, found.caseId, outcomes),
      await resolveCase(scene.owner, found.caseId, body),
    ]) {
      expectError(response, 'RESOLUTION_NOT_APPLICABLE', 409);
      expect((response.body as { errors: { field: string }[] }).errors[0]?.field).toBe(
        'body.outcomes',
      );
    }
    expect(await decisionsOf(found.caseId)).toBe(0);
    expect(await resolutionsOf(found.cardId)).toEqual([]);
    expect(await cardRow(found.cardId)).toEqual(before);
    expect((await finalityOf(found.start)).finality).toBe('UNDER_CASE');
  }

  it('refuses a proposal whose author is no longer an effective member', async () => {
    const scene = await deletionScene();
    const found = await cancelProposal(scene);
    await expectRefused(scene, found, async () => {
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
        [scene.otherOwner.workspaceEpisodeId],
      );
    });
  });

  it('refuses a cancellation whose author is not a Workspace Owner', async () => {
    const scene = await deletionScene();
    const found = await cancelProposal(scene);
    await expectRefused(scene, found, async () => {
      await fixtureClient().query(
        'UPDATE dispute_objections SET submitted_by_user_id = $1 WHERE id = $2',
        [scene.assignee.userId, found.objectionId],
      );
    });
  });

  it('refuses a step whose author no longer holds the role', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    await run(scene, cardId, 'cancel');
    const proposed = await propose(scene.assignee, cardId, base, '/start', {});
    const found = { cardId, ...proposed, start: await changeIdOf(cardId, 'CANCELLED') };
    await expectRefused(scene, found, async () => {
      await fixtureClient().query(
        'UPDATE dispute_objections SET submitted_by_user_id = $1 WHERE id = $2',
        [scene.otherOwner.userId, found.objectionId],
      );
    });
  });

  it('refuses a step while an assignment of the card is on hold', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    await run(scene, cardId, 'cancel');
    const proposed = await propose(scene.assignee, cardId, base, '/start', {});
    const found = { cardId, ...proposed, start: await changeIdOf(cardId, 'CANCELLED') };
    await expectRefused(scene, found, async () => {
      await fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
        [scene.reviewer.workspaceEpisodeId],
      );
    });
  });

  it('refuses a completion in a workspace that requires review', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    await run(scene, cardId, 'start');
    const base = await versionOf(cardId);
    await run(scene, cardId, 'cancel');
    const proposed = await propose(scene.assignee, cardId, base, '/submit', textFor('submit'));
    const found = { cardId, ...proposed, start: await changeIdOf(cardId, 'CANCELLED') };
    await expectRefused(scene, found, async () => {
      await setProposal(found.objectionId, {
        command: 'card.complete',
        expectedVersion: 0,
        workSummary: 'Done',
      });
    });
  });

  it('refuses a replacement of a role that is not on hold', async () => {
    const scene = await deletionScene();
    const found = await cancelProposal(scene);
    await expectRefused(scene, found, async () => {
      await setProposal(found.objectionId, {
        command: 'card.replace-assignment',
        expectedVersion: 0,
        role: 'ASSIGNEE',
        newUserId: scene.otherOwner.userId,
      });
    });
  });

  it('refuses a step that does not start from the status the revert leaves', async () => {
    const scene = await deletionScene();
    const found = await cancelProposal(scene);
    await expectRefused(scene, found, async () => {
      // The reviewer holds the role of the step, so only its origin status can refuse it.
      await fixtureClient().query(
        'UPDATE dispute_objections SET submitted_by_user_id = $1 WHERE id = $2',
        [scene.reviewer.userId, found.objectionId],
      );
      await setProposal(found.objectionId, { command: 'card.begin-review', expectedVersion: 0 });
    });
  });

  it.each([
    ['a blank reason', { command: 'card.cancel', expectedVersion: 0, reason: '   ' }],
    [
      'a field the command does not know',
      { command: 'card.cancel', expectedVersion: 0, reason: 'x', extra: 1 },
    ],
    ['a missing field', { command: 'card.cancel' }],
    ['a value of the wrong type', { command: 'card.cancel', expectedVersion: 'zero', reason: 'x' }],
  ])('refuses a stored proposal with %s', async (_name, proposal) => {
    const scene = await deletionScene();
    const found = await cancelProposal(scene);
    await expectRefused(scene, found, () => setProposal(found.objectionId, proposal));
  });

  it('refuses an edit that would change nothing after the revert', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    const original = (await cardRow(cardId)).title;
    expectOk(
      await as(scene.owner.token)
        .patch(`/cards/${cardId}`)
        .send(await bodyFor(scene.owner, cardId, { title: recordSecret(`Edited ${uuidv7()}`) })),
    );
    const proposed = await propose(
      scene.otherOwner,
      cardId,
      base,
      '',
      { title: recordSecret(`Proposed ${uuidv7()}`) },
      'patch',
    );
    const found = { cardId, ...proposed, start: await changeIdOf(cardId, 'METADATA_EDITED') };
    await expectRefused(scene, found, async () => {
      await setProposal(found.objectionId, {
        command: 'card.edit-metadata',
        expectedVersion: 0,
        title: original,
      });
    });
  });

  it('refuses a replacement whose new holder is not a member', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    await run(scene, cardId, 'start');
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
      [scene.assignee.workspaceEpisodeId],
    );
    const base = await versionOf(cardId);
    await run(scene, cardId, 'cancel');
    const successor = await workspaceActorIn(
      scene.workspaceId,
      scene.organizationId,
      'workspace member',
    );
    const proposed = await propose(scene.otherOwner, cardId, base, '/replace-assignment', {
      role: 'ASSIGNEE',
      newUserId: successor.userId,
    });
    const found = { cardId, ...proposed, start: await changeIdOf(cardId, 'CANCELLED') };
    await expectRefused(scene, found, async () => {
      await setProposal(found.objectionId, {
        command: 'card.replace-assignment',
        expectedVersion: 0,
        role: 'ASSIGNEE',
        newUserId: uuidv7(),
      });
    });
  });

  it('does not offer the selection for a command a decision cannot run, and refuses it', async () => {
    const scene = await deletionScene();
    const found = await cancelProposal(scene);
    await setProposal(found.objectionId, { command: 'card.mystery', expectedVersion: 0 });
    await claimCase(scene.owner, found.caseId);
    const outcomes = [select(found.objectionId)];

    expectError(
      await previewCase(scene.owner, found.caseId, outcomes),
      'RESOLUTION_NOT_APPLICABLE',
      409,
    );
    const preview = dataOf(
      expectOk(
        await previewCase(scene.owner, found.caseId, [
          { objectionId: found.objectionId, outcome: 'PRESERVE_SAVED' },
        ]),
      ),
    );
    expect((preview.objections as { allowedOutcomes: string[] }[])[0]?.allowedOutcomes).toEqual([
      'PRESERVE_SAVED',
    ]);
  });

  it.each([
    ['begin-review', 'reviewer', {}],
    ['start', 'assignee', {}],
    ['submit', 'assignee', { workSummary: 'Summary' }],
  ] as const)(
    'refuses a %s against an approval: only the step from review is run on its status',
    async (command, who, fields) => {
      const scene = await deletionScene();
      const found = await revisionAgainstApproval(scene);
      await expectRefused(scene, found, async () => {
        await setProposal(found.objectionId, {
          command: `card.${command}`,
          expectedVersion: 0,
          ...fields,
        });
        await fixtureClient().query(
          'UPDATE dispute_objections SET submitted_by_user_id = $1 WHERE id = $2',
          [who === 'reviewer' ? scene.reviewer.userId : scene.assignee.userId, found.objectionId],
        );
      });
    },
  );

  it('refuses a request for a revision whose author no longer holds the reviewer role', async () => {
    const scene = await deletionScene();
    const found = await revisionAgainstApproval(scene);
    await expectRefused(scene, found, () =>
      fixtureClient()
        .query('UPDATE dispute_objections SET submitted_by_user_id = $1 WHERE id = $2', [
          scene.otherOwner.userId,
          found.objectionId,
        ])
        .then(() => undefined),
    );
  });
});

describe('a case with several objections to one change', () => {
  /** The owner edits the title; each owner proposes another title from the version before. */
  async function twoTitleEdits(scene: DeletionScene) {
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    const edit = await bodyFor(scene.owner, cardId, { title: recordSecret(`Edited ${uuidv7()}`) });
    expectOk(await as(scene.owner.token).patch(`/cards/${cardId}`).send(edit));
    const title = () => ({ title: recordSecret(`Proposed ${uuidv7()}`) });
    const first = await propose(scene.owner, cardId, base, '', title(), 'patch');
    const second = await propose(scene.otherOwner, cardId, base, '', title(), 'patch');
    return { cardId, caseId: first.caseId, first: first.objectionId, second: second.objectionId };
  }

  it('refuses two selections that write the status as a validation error, not as a step that cannot run', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    await run(scene, cardId, 'start');
    const first = await propose(scene.owner, cardId, base, '/cancel', textFor('cancel'));
    const second = await propose(scene.otherOwner, cardId, base, '/cancel', textFor('cancel'));
    await claimCase(scene.owner, first.caseId);

    expectError(
      await previewCase(scene.owner, first.caseId, [
        select(first.objectionId),
        select(second.objectionId),
      ]),
      'VALIDATION_ERROR',
      400,
    );
  });

  it('refuses two selections that write one field, and a selection beside a preserved change', async () => {
    const scene = await deletionScene();
    const found = await twoTitleEdits(scene);
    await claimCase(scene.owner, found.caseId);

    expectError(
      await previewCase(scene.owner, found.caseId, [select(found.first), select(found.second)]),
      'VALIDATION_ERROR',
      400,
    );
    expectError(
      await previewCase(scene.owner, found.caseId, [
        select(found.first),
        { objectionId: found.second, outcome: 'PRESERVE_SAVED' },
      ]),
      'VALIDATION_ERROR',
      400,
    );
    expect(await decisionsOf(found.caseId)).toBe(0);
  });

  it('applies two selections that write different fields, each on the result of the one before', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    const edit = await bodyFor(scene.owner, cardId, {
      title: recordSecret(`Edited ${uuidv7()}`),
      priority: 'LOW',
    });
    expectOk(await as(scene.owner.token).patch(`/cards/${cardId}`).send(edit));
    const wanted = recordSecret(`Proposed ${uuidv7()}`);
    const first = await propose(scene.owner, cardId, base, '', { title: wanted }, 'patch');
    const second = await propose(scene.otherOwner, cardId, base, '', { priority: 'HIGH' }, 'patch');

    await decide(scene, first.caseId, [select(first.objectionId), select(second.objectionId)]);

    expect(await cardRow(cardId)).toMatchObject({ title: wanted, priority: 'HIGH' });
    expect((await resolutionsOf(cardId)).length).toBe(1);
  });

  it('reverts once for a selection and a granted correction of the same change', async () => {
    const scene = await deletionScene();
    const cardId = await createCard(scene);
    const base = await versionOf(cardId);
    await run(scene, cardId, 'start');
    const proposed = await propose(scene.owner, cardId, base, '/cancel', textFor('cancel'));
    const manual = await manualDispute(scene.assignee, cardId, await changeIdOf(cardId, 'STARTED'));

    await decide(scene, proposed.caseId, [
      select(proposed.objectionId),
      { objectionId: manual.objectionId, outcome: 'GRANT_CORRECTION' },
    ]);

    expect((await cardRow(cardId)).status).toBe('CANCELLED');
    const resolutions = await resolutionsOf(cardId);
    expect(resolutions.length).toBe(1);
    const rows = await testDb().prisma.$queryRaw<{ id: string | null }[]>`
      SELECT resulting_change_id AS id FROM dispute_objection_outcomes
       WHERE decision_id IN (SELECT id FROM dispute_decisions WHERE case_id = ${proposed.caseId}::uuid)`;
    expect(rows.map((row) => row.id)).toEqual([resolutions[0]?.id, resolutions[0]?.id]);
  });

  it.each(['FINAL', 'RESOLVED'] as const)(
    'replaces the later changes the proposal overlaps in the preview, and refuses when one is %s',
    async (finality) => {
      const scene = await deletionScene();
      const cardId = await createCard(scene);
      const base = await versionOf(cardId);
      await run(scene, cardId, 'start');
      await run(scene, cardId, 'submit');
      const submit = await changeIdOf(cardId, 'SUBMITTED');
      const { caseId, objectionId } = await propose(
        scene.owner,
        cardId,
        base,
        '/cancel',
        textFor('cancel'),
      );
      await claimCase(scene.owner, caseId);
      const outcomes = [select(objectionId)];
      const { body, preview } = await readyToResolve(scene.owner, caseId, outcomes);
      expect(
        (preview.impact as { outcomes: { supersedes: string[] }[] }).outcomes[0]?.supersedes,
      ).toEqual([submit]);

      await setChangeWindow(fixtureClient(), submit, { finality });

      expectError(
        await previewCase(scene.owner, caseId, outcomes),
        'RESOLUTION_NOT_APPLICABLE',
        409,
      );
      expectError(await resolveCase(scene.owner, caseId, body), 'RESOLUTION_NOT_APPLICABLE', 409);
      expect((await cardRow(cardId)).status).toBe('AWAITING_REVIEW');
    },
  );
});
