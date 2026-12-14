// What a correcting decision does to the rest of the history, and which decisions are refused
// (System Design §4.5; AC-43). A later change that wrote what the revert writes is replaced and
// shown to the handler before the decision; a later change that is already settled cannot be
// replaced, so the correction is refused; and outcomes that disagree about one element are not a
// decision at all. The cards go through the real commands, the cases through the real routes.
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
import { bodyFor, deletionScene, type DeletionScene } from '../support/deletion-scene';
import { insertAttachment, setChangeWindow } from '../support/fixtures';
import {
  expectError,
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

const changeIdOf = async (cardId: string, type: string): Promise<string> => {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = ${type}::card_change_type
     ORDER BY sequence DESC LIMIT 1`;
  if (row === undefined) throw new Error(`The card has no ${type} change.`);
  return row.id;
};

const changeState = async (changeId: string) => {
  const [row] = await testDb().prisma.$queryRaw<
    { finality: string; supersededBy: string | null }[]
  >`
    SELECT finality::text AS finality, superseded_by_change_id AS "supersededBy"
      FROM card_changes WHERE id = ${changeId}::uuid`;
  if (row === undefined) throw new Error('No such change.');
  return row;
};

const cardStatus = async (cardId: string): Promise<string> => {
  const [row] = await testDb().prisma.$queryRaw<{ status: string }[]>`
    SELECT status::text AS status FROM cards WHERE id = ${cardId}::uuid`;
  return row?.status ?? '';
};

/** A card that was started and then submitted, with a dispute of the start claimed by the owner. */
async function startedAndSubmitted() {
  const cardId = await createCard(s);
  const started = async (
    actor: Actor,
    command: 'start' | 'submit',
    text: Record<string, unknown> = {},
  ) =>
    expectOk(await post(actor, `/cards/${cardId}/${command}`, await bodyFor(actor, cardId, text)));
  await started(s.assignee, 'start');
  await started(s.assignee, 'submit', { workSummary: recordSecret(`Summary ${uuidv7()}`) });
  const start = await changeIdOf(cardId, 'STARTED');
  const submit = await changeIdOf(cardId, 'SUBMITTED');
  const { caseId, objectionId } = await manualDispute(s.assignee, cardId, start);
  await claimCase(s.owner, caseId);
  return { cardId, start, submit, caseId, objectionId };
}

describe('the changes a correction replaces (AC-43)', () => {
  it('shows a later change that wrote the same element, and marks it replaced when the decision is confirmed', async () => {
    const c = await startedAndSubmitted();
    const outcomes = [{ objectionId: c.objectionId, outcome: 'GRANT_CORRECTION' }];
    const { body, preview } = await readyToResolve(s.owner, c.caseId, outcomes);
    expect(
      (preview.impact as { outcomes: { supersedes: string[] }[] }).outcomes[0]?.supersedes,
    ).toEqual([c.submit]);

    expectOk(await resolveCase(s.owner, c.caseId, body));

    const [outcome] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT resulting_change_id AS id FROM dispute_objection_outcomes
       WHERE objection_id = ${c.objectionId}::uuid`;
    for (const replaced of [c.start, c.submit]) {
      expect(await changeState(replaced)).toEqual({
        finality: 'SUPERSEDED',
        supersededBy: outcome?.id,
      });
    }
    expect(await cardStatus(c.cardId)).toBe('TO_DO');
  });

  it.each(['FINAL', 'RESOLVED'] as const)(
    'refuses the correction, in the preview and at confirmation, when a later change that it would replace is %s',
    async (finality) => {
      const c = await startedAndSubmitted();
      const outcomes = [{ objectionId: c.objectionId, outcome: 'GRANT_CORRECTION' }];
      const { body } = await readyToResolve(s.owner, c.caseId, outcomes);
      await setChangeWindow(fixtureClient(), c.submit, { finality });

      expectError(await previewCase(s.owner, c.caseId, outcomes), 'RESOLUTION_NOT_APPLICABLE', 409);
      expectError(await resolveCase(s.owner, c.caseId, body), 'RESOLUTION_NOT_APPLICABLE', 409);
      expect(await cardStatus(c.cardId)).toBe('AWAITING_REVIEW');
      expect((await changeState(c.start)).finality).toBe('UNDER_CASE');
    },
  );
});

describe('what a card creation allows', () => {
  it('offers only PRESERVE_SAVED for the change that created the card, and refuses a correction of it', async () => {
    const cardId = await createCard(s);
    const created = await changeIdOf(cardId, 'CREATED');
    const { caseId, objectionId } = await manualDispute(s.assignee, cardId, created);
    await claimCase(s.owner, caseId);

    const { preview } = await readyToResolve(s.owner, caseId, [
      { objectionId, outcome: 'PRESERVE_SAVED' },
    ]);
    const objections = preview.objections as { objectionId: string; allowedOutcomes: string[] }[];
    expect(objections.find((o) => o.objectionId === objectionId)?.allowedOutcomes).toEqual([
      'PRESERVE_SAVED',
    ]);
    expectError(
      await previewCase(s.owner, caseId, [{ objectionId, outcome: 'GRANT_CORRECTION' }]),
      'RESOLUTION_NOT_APPLICABLE',
      409,
    );
  });
});

describe('outcomes that disagree', () => {
  it('refuses a grant and a preserve of the same change, with a validation error on the outcomes', async () => {
    const cardId = await createCard(s);
    expectOk(await post(s.assignee, `/cards/${cardId}/start`, await bodyFor(s.assignee, cardId)));
    const start = await changeIdOf(cardId, 'STARTED');
    const first = await manualDispute(s.assignee, cardId, start);
    const second = await manualDispute(s.reviewer, cardId, start);
    await claimCase(s.owner, first.caseId);

    expectError(
      await previewCase(s.owner, first.caseId, [
        { objectionId: first.objectionId, outcome: 'GRANT_CORRECTION' },
        { objectionId: second.objectionId, outcome: 'PRESERVE_SAVED' },
      ]),
      'VALIDATION_ERROR',
      400,
    );
  });

  it("refuses a correction that would replace another outcome's change", async () => {
    const c = await startedAndSubmitted();
    const second = await manualDispute(s.reviewer, c.cardId, c.submit);
    expectError(
      await previewCase(s.owner, c.caseId, [
        { objectionId: c.objectionId, outcome: 'GRANT_CORRECTION' },
        { objectionId: second.objectionId, outcome: 'PRESERVE_SAVED' },
      ]),
      'VALIDATION_ERROR',
      400,
    );
  });

  it('merges two grants of the same change into one correction', async () => {
    const cardId = await createCard(s);
    expectOk(await post(s.assignee, `/cards/${cardId}/start`, await bodyFor(s.assignee, cardId)));
    const start = await changeIdOf(cardId, 'STARTED');
    const first = await manualDispute(s.assignee, cardId, start);
    const second = await manualDispute(s.reviewer, cardId, start);
    await claimCase(s.owner, first.caseId);
    const { body } = await readyToResolve(s.owner, first.caseId, [
      { objectionId: first.objectionId, outcome: 'GRANT_CORRECTION' },
      { objectionId: second.objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.owner, first.caseId, body));

    const rows = await testDb().prisma.$queryRaw<{ id: string | null }[]>`
      SELECT resulting_change_id AS id FROM dispute_objection_outcomes
       WHERE decision_id = (SELECT id FROM dispute_decisions WHERE case_id = ${first.caseId}::uuid)`;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.id).not.toBeNull();
    expect(rows[0]?.id).toBe(rows[1]?.id);
    const [count] = await testDb().prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM card_changes
       WHERE card_id = ${cardId}::uuid AND change_type = 'RESOLUTION_APPLIED'::card_change_type`;
    expect(Number(count?.n)).toBe(1);
  });
});

describe('a decision that corrects more than one change', () => {
  const versionAndRevision = async (cardId: string) => {
    const [row] = await testDb().prisma.$queryRaw<{ version: number; revision: bigint }[]>`
      SELECT c.version::integer AS version, b.board_revision AS revision
        FROM cards c JOIN boards b ON b.id = c.board_id WHERE c.id = ${cardId}::uuid`;
    return { version: row?.version ?? 0, revision: Number(row?.revision) };
  };
  const fileState = async (attachmentId: string) => {
    const [row] = await testDb().prisma.$queryRaw<{ state: string }[]>`
      SELECT state::text AS state FROM attachments WHERE id = ${attachmentId}::uuid`;
    return row?.state;
  };
  const removedFile = (cardId: string) =>
    insertAttachment(fixtureClient(), { cardId, state: 'REMOVED', withRemoval: true });
  const grantEach = (ids: string[]) =>
    ids.map((objectionId) => ({ objectionId, outcome: 'GRANT_CORRECTION' }));

  it('writes one change for each, advances the version for each and the board revision once', async () => {
    const cardId = await createCard(s);
    const first = await removedFile(cardId);
    const second = await removedFile(cardId);
    const one = await manualDispute(s.assignee, cardId, first.removedChangeId ?? '');
    const two = await manualDispute(s.reviewer, cardId, second.removedChangeId ?? '');
    await claimCase(s.owner, one.caseId);
    const before = await versionAndRevision(cardId);

    const { body } = await readyToResolve(
      s.owner,
      one.caseId,
      grantEach([one.objectionId, two.objectionId]),
    );
    expectOk(await resolveCase(s.owner, one.caseId, body));

    expect(await versionAndRevision(cardId)).toEqual({
      version: before.version + 2,
      revision: before.revision + 1,
    });
    expect(await fileState(first.attachmentId)).toBe('ACTIVE');
    expect(await fileState(second.attachmentId)).toBe('ACTIVE');
    const [count] = await testDb().prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM card_changes
       WHERE card_id = ${cardId}::uuid AND change_type = 'RESOLUTION_APPLIED'::card_change_type`;
    expect(Number(count?.n)).toBe(2);
  });

  it('judges the restored files together against the cap of five active files', async () => {
    const cardId = await createCard(s);
    const first = await removedFile(cardId);
    const second = await removedFile(cardId);
    for (let index = 0; index < 4; index += 1) await insertAttachment(fixtureClient(), { cardId });
    const one = await manualDispute(s.assignee, cardId, first.removedChangeId ?? '');
    const two = await manualDispute(s.reviewer, cardId, second.removedChangeId ?? '');
    await claimCase(s.owner, one.caseId);

    expectError(
      await previewCase(s.owner, one.caseId, grantEach([one.objectionId, two.objectionId])),
      'RESOLUTION_NOT_APPLICABLE',
      409,
    );
    const { body } = await readyToResolve(s.owner, one.caseId, [
      ...grantEach([one.objectionId]),
      { objectionId: two.objectionId, outcome: 'PRESERVE_SAVED' },
    ]);
    expectOk(await resolveCase(s.owner, one.caseId, body));
    expect(await fileState(first.attachmentId)).toBe('ACTIVE');
    expect(await fileState(second.attachmentId)).toBe('REMOVED');
  });

  it('accepts keeping the older change and correcting the newer one of the same element', async () => {
    const c = await startedAndSubmitted();
    const second = await manualDispute(s.reviewer, c.cardId, c.submit);
    const { body } = await readyToResolve(s.owner, c.caseId, [
      { objectionId: c.objectionId, outcome: 'PRESERVE_SAVED' },
      { objectionId: second.objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.owner, c.caseId, body));

    expect(await cardStatus(c.cardId)).toBe('IN_PROGRESS');
    expect((await changeState(c.start)).finality).toBe('RESOLVED');
    expect((await changeState(c.submit)).finality).toBe('SUPERSEDED');
  });

  it('refuses two restored holders that would leave one member as assignee and reviewer', async () => {
    const a = await deletionScene();
    const cardId = await createCard(a);
    const w = await workspaceActorIn(a.workspaceId, a.organizationId, 'workspace member');
    const z = await workspaceActorIn(a.workspaceId, a.organizationId, 'workspace member');
    const query = (sql: string, params: unknown[]) => fixtureClient().query(sql, params);
    await query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = ANY($1)', [
      [z.workspaceEpisodeId, a.assignee.workspaceEpisodeId],
    ]);
    const away = (who: Actor & { workspaceEpisodeId: string | null }, away: boolean) =>
      query(
        away
          ? `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`
          : `UPDATE workspace_memberships SET status = 'ACTIVE', deactivated_at = NULL WHERE id = $1`,
        [who.workspaceEpisodeId],
      );
    const replace = async (role: string, newUserId: string) =>
      expectOk(
        await post(
          a.owner,
          `/cards/${cardId}/replace-assignment`,
          await bodyFor(a.owner, cardId, { role, newUserId }),
        ),
      );

    // The assignee is replaced while away, then the reviewer by the first assignee, who is later
    // replaced as reviewer while away: restoring both puts that person in both roles.
    await away(a.assignee, true);
    await replace('ASSIGNEE', w.userId);
    const asAssignee = await changeIdOf(cardId, 'ASSIGNMENT_REPLACED');
    await away(a.assignee, false);
    await away(a.reviewer, true);
    await replace('REVIEWER', a.assignee.userId);
    await away(a.reviewer, false);
    await away(a.assignee, true);
    await replace('REVIEWER', z.userId);
    const asReviewer = await changeIdOf(cardId, 'ASSIGNMENT_REPLACED');
    await away(a.assignee, false);

    const one = await manualDispute(w, cardId, asAssignee);
    const two = await manualDispute(z, cardId, asReviewer);
    await claimCase(a.owner, one.caseId);
    const before = await versionAndRevision(cardId);

    expectError(
      await previewCase(a.owner, one.caseId, grantEach([one.objectionId, two.objectionId])),
      'RESOLUTION_NOT_APPLICABLE',
      409,
    );
    const { body } = await readyToResolve(a.owner, one.caseId, [
      ...grantEach([one.objectionId]),
      { objectionId: two.objectionId, outcome: 'PRESERVE_SAVED' },
    ]);
    expectOk(await resolveCase(a.owner, one.caseId, body));
    expect((await versionAndRevision(cardId)).version).toBe(before.version + 1);
  });
  it('judges a restored holder against the other role as it stays, and two restores that are valid only together as one', async () => {
    const a = await deletionScene();
    const cardId = await createCard(a);
    const w = await workspaceActorIn(a.workspaceId, a.organizationId, 'workspace member');
    await fixtureClient().query(
      'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
      [a.assignee.workspaceEpisodeId],
    );
    const setStatus = (who: { workspaceEpisodeId: string | null }, away: boolean) =>
      fixtureClient().query(
        away
          ? `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`
          : `UPDATE workspace_memberships SET status = 'ACTIVE', deactivated_at = NULL WHERE id = $1`,
        [who.workspaceEpisodeId],
      );
    const replace = async (role: string, newUserId: string) =>
      expectOk(
        await post(
          a.owner,
          `/cards/${cardId}/replace-assignment`,
          await bodyFor(a.owner, cardId, { role, newUserId }),
        ),
      );
    // The first assignee is replaced while away, then the first reviewer is replaced by that
    // person: restoring only the assignee would put the same member in both roles.
    await setStatus(a.assignee, true);
    await replace('ASSIGNEE', w.userId);
    const asAssignee = await changeIdOf(cardId, 'ASSIGNMENT_REPLACED');
    await setStatus(a.assignee, false);
    await setStatus(a.reviewer, true);
    await replace('REVIEWER', a.assignee.userId);
    const asReviewer = await changeIdOf(cardId, 'ASSIGNMENT_REPLACED');
    await setStatus(a.reviewer, false);

    const one = await manualDispute(w, cardId, asAssignee);
    const two = await manualDispute(a.assignee, cardId, asReviewer);
    await claimCase(a.owner, one.caseId);

    expectError(
      await previewCase(a.owner, one.caseId, [
        ...grantEach([one.objectionId]),
        { objectionId: two.objectionId, outcome: 'PRESERVE_SAVED' },
      ]),
      'RESOLUTION_NOT_APPLICABLE',
      409,
    );
    const { body } = await readyToResolve(
      a.owner,
      one.caseId,
      grantEach([one.objectionId, two.objectionId]),
    );
    expectOk(await resolveCase(a.owner, one.caseId, body));
    const [holders] = await testDb().prisma.$queryRaw<{ assignee: string; reviewer: string }[]>`
      SELECT assignee_user_id AS assignee, reviewer_user_id AS reviewer
        FROM cards WHERE id = ${cardId}::uuid`;
    expect(holders).toEqual({ assignee: a.assignee.userId, reviewer: a.reviewer.userId });
  });

  it('replaces the later removal of an added file when the addition is corrected, and the file stays removed by the resolution', async () => {
    const cardId = await createCard(s);
    const file = await insertAttachment(fixtureClient(), {
      cardId,
      state: 'REMOVED',
      withRemoval: true,
    });
    const removal = file.removedChangeId ?? '';
    const { caseId, objectionId } = await manualDispute(s.assignee, cardId, file.addedChangeId);
    await claimCase(s.owner, caseId);

    const { body, preview } = await readyToResolve(s.owner, caseId, grantEach([objectionId]));
    expect(
      (preview.impact as { outcomes: { supersedes: string[] }[] }).outcomes[0]?.supersedes,
    ).toEqual([removal]);
    expectOk(await resolveCase(s.owner, caseId, body));

    const [applied] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes
       WHERE card_id = ${cardId}::uuid AND change_type = 'RESOLUTION_APPLIED'::card_change_type`;
    const [row] = await testDb().prisma.$queryRaw<{ state: string; removedBy: string | null }[]>`
      SELECT state::text AS state, removed_change_id AS "removedBy"
        FROM attachments WHERE id = ${file.attachmentId}::uuid`;
    expect(row).toEqual({ state: 'REMOVED', removedBy: applied?.id });
    expect((await changeState(removal)).finality).toBe('SUPERSEDED');
  });
});
