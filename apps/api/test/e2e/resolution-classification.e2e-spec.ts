// What a decision leaves for the classification of a later command (System Design §4.8.2 step 3,
// V-03): a command read before a decision that writes an element the decision did not write is
// applied on the current state; one that writes an element the decision wrote is refused with
// STALE_REFRESH (step 5: a resolution cannot be disputed). The cases go through the real routes
// and the decisions through the real decision routes, so the write set under test is the one a
// decision records, not a fixture. A decision's own plan reads the same write sets: a correction
// is refused only for a later change that wrote the same element and is settled, and a later
// resolution that wrote it counts (FR-30, System Design §4.5).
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
  codeOf,
  dataOf,
  deletionScene,
  type DeletionScene,
  preparedCard,
} from '../support/deletion-scene';
import { commentContextRef } from '../support/fixtures';
import {
  as,
  expectCommentRecorded,
  expectError,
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

const patchCard = (actor: Actor, cardId: string, body: object) =>
  as(actor.token).patch(`/cards/${cardId}`).send(body);

async function changeIdOf(cardId: string, type: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = ${type}::card_change_type
     ORDER BY sequence DESC LIMIT 1`;
  if (row === undefined) throw new Error(`The card has no ${type} change.`);
  return row.id;
}

async function columns(cardId: string): Promise<{ title: string; priority: string }> {
  const [row] = await testDb().prisma.$queryRaw<{ title: string; priority: string }[]>`
    SELECT title, priority::text AS priority FROM cards WHERE id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('The card is gone.');
  return row;
}

describe('a decision that corrects a metadata edit', () => {
  let cardId: string;
  let before: { title: string; priority: string };
  let priorityEdit: Record<string, unknown>;
  let titleEdit: Record<string, unknown>;

  beforeAll(async () => {
    cardId = await createCard(s);
    before = await columns(cardId);
    expectOk(
      await patchCard(
        s.owner,
        cardId,
        await bodyFor(s.owner, cardId, { title: recordSecret(`Edited ${uuidv7()}`) }),
      ),
    );
    // Two tabs of the owner read the card after that edit and before the decision.
    priorityEdit = await bodyFor(s.owner, cardId, { priority: 'HIGH' });
    titleEdit = await bodyFor(s.owner, cardId, { title: recordSecret(`Again ${uuidv7()}`) });
    const { caseId, objectionId } = await manualDispute(
      s.assignee,
      cardId,
      await changeIdOf(cardId, 'METADATA_EDITED'),
    );
    await claimCase(s.otherOwner, caseId);
    const { body } = await readyToResolve(s.otherOwner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.otherOwner, caseId, body));
  });

  it('applies an edit of another field from a view read before it', async () => {
    const response = await patchCard(s.owner, cardId, priorityEdit);
    expect(response.status).toBe(200);
    expect(codeOf(response)).toBe('OK');
    expect((await columns(cardId)).priority).toBe('HIGH');
  });

  it('refuses an edit of the field the decision wrote with STALE_REFRESH, and writes nothing', async () => {
    const response = await patchCard(s.owner, cardId, titleEdit);
    expect(response.status).toBe(409);
    expect(codeOf(response)).toBe('STALE_REFRESH');
    expect((await columns(cardId)).title).toBe(before.title);
  });
});

describe('a decision that corrects the upload of a file', () => {
  it('applies an edit of a metadata field from a view read before it', async () => {
    const card = await preparedCard(s);
    const attached = await changeIdOf(card.cardId, 'ATTACHMENT_ADDED');
    const { caseId, objectionId } = await manualDispute(s.reviewer, card.cardId, attached);
    const edit = await bodyFor(s.owner, card.cardId, { priority: 'HIGH' });
    await claimCase(s.otherOwner, caseId);
    const { body } = await readyToResolve(s.otherOwner, caseId, [
      { objectionId, outcome: 'GRANT_CORRECTION' },
    ]);
    expectOk(await resolveCase(s.otherOwner, caseId, body));

    const response = await patchCard(s.owner, card.cardId, edit);
    expect(response.status).toBe(200);
    expect(codeOf(response)).toBe('OK');
    expect((await columns(card.cardId)).priority).toBe('HIGH');
  });
});

describe('a decision that selects a competing edit of a comment', () => {
  it('applies an edit of a metadata field from a view read before it', async () => {
    const cardId = await createCard(s);
    const created = await post(s.assignee, `/cards/${cardId}/comments`, {
      operationId: uuidv7(),
      body: recordSecret(`Comment ${uuidv7()}`),
    });
    const commentId = dataOf(expectOk(created)).commentId as string;
    // Two edits of the author from the version both read: the second conflicts with the first.
    const editFromV1 = async () =>
      as(s.assignee.token)
        .patch(`/comments/${commentId}`)
        .send({
          operationId: uuidv7(),
          expectedVersionNo: 1,
          contextRef: await commentContextRef(fixtureClient(), s.assignee.userId, commentId, {
            version: 1,
          }),
          body: recordSecret(`Comment ${uuidv7()}`),
        });
    expectOk(await editFromV1());
    const { caseId } = expectCommentRecorded(await editFromV1());

    const edit = await bodyFor(s.owner, cardId, { priority: 'HIGH' });
    await claimCase(s.otherOwner, caseId);
    const rows = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM dispute_objections WHERE case_id = ${caseId}::uuid`;
    const { body } = await readyToResolve(
      s.otherOwner,
      caseId,
      rows.map((row) => ({ objectionId: row.id, outcome: 'SELECT_PROPOSAL' })),
    );
    expectOk(await resolveCase(s.otherOwner, caseId, body));

    const response = await patchCard(s.owner, cardId, edit);
    expect(response.status).toBe(200);
    expect(codeOf(response)).toBe('OK');
    expect((await columns(cardId)).priority).toBe('HIGH');
  });
});

describe('a correction of an older change after a decision', () => {
  const edit = async (cardId: string, fields: Record<string, unknown>) =>
    expectOk(await patchCard(s.owner, cardId, await bodyFor(s.owner, cardId, fields)));

  const grantOf = async (cardId: string, targetChangeId: string) => {
    const { caseId, objectionId } = await manualDispute(s.assignee, cardId, targetChangeId);
    await claimCase(s.otherOwner, caseId);
    return { caseId, outcomes: [{ objectionId, outcome: 'GRANT_CORRECTION' }] };
  };

  /** The ids of the card's first two metadata edits, oldest first. */
  async function changeIdsOf(cardId: string): Promise<[string, string]> {
    const rows = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes
       WHERE card_id = ${cardId}::uuid AND change_type = 'METADATA_EDITED'::card_change_type
       ORDER BY sequence LIMIT 2`;
    const [first, second] = rows;
    if (first === undefined || second === undefined) throw new Error('Two edits were expected.');
    return [first.id, second.id];
  }

  it('is granted when the decision before it wrote another element', async () => {
    const cardId = await createCard(s);
    const before = await columns(cardId);
    await edit(cardId, { priority: 'HIGH' });
    await edit(cardId, { title: recordSecret(`Edited ${uuidv7()}`) });
    const [priorityEdit, titleEdit] = await changeIdsOf(cardId);
    const first = await grantOf(cardId, titleEdit);
    const firstBody = (await readyToResolve(s.otherOwner, first.caseId, first.outcomes)).body;
    expectOk(await resolveCase(s.otherOwner, first.caseId, firstBody));

    const second = await grantOf(cardId, priorityEdit);
    const { body } = await readyToResolve(s.otherOwner, second.caseId, second.outcomes);
    expectOk(await resolveCase(s.otherOwner, second.caseId, body));
    expect(await columns(cardId)).toEqual(before);
  });

  it('is refused when the decision before it wrote the same element, and writes no decision', async () => {
    const cardId = await createCard(s);
    await edit(cardId, { title: recordSecret(`Edited ${uuidv7()}`) });
    await edit(cardId, { title: recordSecret(`Again ${uuidv7()}`) });
    const [firstEdit, secondEdit] = await changeIdsOf(cardId);
    const first = await grantOf(cardId, secondEdit);
    const firstBody = (await readyToResolve(s.otherOwner, first.caseId, first.outcomes)).body;
    expectOk(await resolveCase(s.otherOwner, first.caseId, firstBody));

    const second = await grantOf(cardId, firstEdit);
    expectError(
      await previewCase(s.otherOwner, second.caseId, second.outcomes),
      'RESOLUTION_NOT_APPLICABLE',
      409,
    );
    const [decisions] = await testDb().prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::integer AS n FROM dispute_decisions WHERE case_id = ${second.caseId}::uuid`;
    expect(decisions?.n).toBe(0);
  });
});
