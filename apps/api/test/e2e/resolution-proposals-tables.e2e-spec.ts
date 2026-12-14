// A decision that selects a competing proposal for the commands that write a table other than the
// card's row (FR-30, System Design §4.5): the author's edit or deletion of a comment, which no
// revert precedes because a comment change only stands, and the removal of a file, which runs on
// the card the revert leaves. Each is run under its command's own rules, now, as one
// RESOLUTION_APPLIED change that has no dispute window; a stored proposal that no longer passes is
// a refusal that writes nothing. The deletion request and the finalization of an upload are not
// offered: the design does not say how a resolution, which has no window, would create the request
// or name the file's uploader. The cards go through the real commands, the cases through the real
// routes.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  type Actor,
  claimCase,
  expectOk,
  post,
  previewCase,
  readyToResolve,
  resolveCase,
} from '../support/case-scene';
import {
  bodyFor,
  deletionScene,
  type DeletionScene,
  type PreparedCard,
  preparedCard,
  versionOf,
} from '../support/deletion-scene';
import { commentContextRef } from '../support/fixtures';
import {
  as,
  expectCommentRecorded,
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

const select = (objectionId: string) => ({ objectionId, outcome: 'SELECT_PROPOSAL' });
const text = (): string => recordSecret(`Comment ${uuidv7()}`);

/** A comment command's body, based on `version` of the comment and holding the token for it. */
async function commentBody(
  author: Actor,
  commentId: string,
  version: number,
  fields: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return {
    operationId: uuidv7(),
    expectedVersionNo: version,
    contextRef: await commentContextRef(fixtureClient(), author.userId, commentId, { version }),
    ...fields,
  };
}

const sendEdit = (author: Actor, commentId: string, body: Record<string, unknown>) =>
  as(author.token)
    .patch(`/comments/${commentId}`)
    .send(body)
    .then((response) => response);
const sendDelete = (author: Actor, commentId: string, body: Record<string, unknown>) =>
  as(author.token)
    .post(`/comments/${commentId}/delete`)
    .send(body)
    .then((response) => response);

interface CommentCase {
  readonly cardId: string;
  readonly commentId: string;
  readonly caseId: string;
  readonly objectionId: string;
  /** The author's earlier command, which the proposal conflicts with. */
  readonly target: string;
  readonly earlierText: string;
  readonly proposedText: string;
}

async function changeIdOf(cardId: string, type: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes
     WHERE card_id = ${cardId}::uuid AND change_type = ${type}::card_change_type
     ORDER BY sequence DESC LIMIT 1`;
  if (row === undefined) throw new Error(`The card has no ${type} change.`);
  return row.id;
}

/**
 * The author's two tabs: both read version 1 of the comment, the first acts (`earlier`), and the
 * second's command (`proposal`) becomes an objection of the card's case.
 */
async function commentCase(
  scene: DeletionScene,
  proposal: 'edit' | 'delete',
  earlier: 'edit' | 'delete' = 'edit',
): Promise<CommentCase> {
  const card = await preparedCard(scene);
  const author = scene.assignee;
  const proposedText = text();
  const earlierText = text();
  const held = await commentBody(
    author,
    card.commentId,
    1,
    proposal === 'edit' ? { body: proposedText } : {},
  );
  const first = await commentBody(
    author,
    card.commentId,
    1,
    earlier === 'edit' ? { body: earlierText } : {},
  );
  expectOk(
    earlier === 'edit'
      ? await sendEdit(author, card.commentId, first)
      : await sendDelete(author, card.commentId, first),
  );
  const recorded = expectCommentRecorded(
    proposal === 'edit'
      ? await sendEdit(author, card.commentId, held)
      : await sendDelete(author, card.commentId, held),
  );
  return {
    cardId: card.cardId,
    commentId: card.commentId,
    caseId: recorded.caseId,
    objectionId: recorded.objectionId,
    target: await changeIdOf(
      card.cardId,
      earlier === 'edit' ? 'COMMENT_EDITED' : 'COMMENT_DELETED',
    ),
    earlierText,
    proposedText,
  };
}

interface CommentState {
  readonly currentVersionNo: number;
  readonly deleted: boolean;
  readonly bodies: string[];
}

async function commentOf(commentId: string): Promise<CommentState> {
  const [row] = await testDb().prisma.$queryRaw<CommentState[]>`
    SELECT c.current_version_no AS "currentVersionNo", c.deleted_at IS NOT NULL AS deleted,
           ARRAY(SELECT v.body FROM comment_versions v WHERE v.comment_id = c.id
                  ORDER BY v.version_no) AS bodies
      FROM comments c WHERE c.id = ${commentId}::uuid`;
  if (row === undefined) throw new Error('No such comment.');
  return row;
}

interface ResolutionRow {
  readonly id: string;
  readonly commentId: string | null;
  readonly commentVersionId: string | null;
  readonly attachmentId: string | null;
  readonly closesAt: Date | null;
  readonly finality: string;
  readonly fromVersion: number;
  readonly toVersion: number;
}

const resolutionsOf = (cardId: string): Promise<ResolutionRow[]> =>
  testDb().prisma.$queryRaw<ResolutionRow[]>`
    SELECT id, comment_id AS "commentId", comment_version_id AS "commentVersionId",
           attachment_id AS "attachmentId", dispute_closes_at AS "closesAt",
           finality::text AS finality, base_card_version::integer AS "fromVersion",
           resulting_card_version::integer AS "toVersion"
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

const decisionsOf = async (caseId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::integer AS n FROM dispute_decisions WHERE case_id = ${caseId}::uuid`;
  return row?.n ?? 0;
};

const boardRevisionOf = async (cardId: string): Promise<number> => {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT b.board_revision AS revision FROM boards b JOIN cards c ON c.board_id = b.id
     WHERE c.id = ${cardId}::uuid`;
  return Number(row?.revision);
};

type Effects = { element: string; to: string | null }[];
const effectsOf = (preview: Record<string, unknown>): Effects =>
  (preview.impact as { outcomes: { resultingChange: { effects: Effects } | null }[] }).outcomes[0]
    ?.resultingChange?.effects ?? [];

/** The scene's owner claims the case and confirms the selection. */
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

const setProposal = (objectionId: string, proposal: object) =>
  fixtureClient().query(
    'UPDATE dispute_objections SET proposed_command = $1::jsonb WHERE id = $2',
    [JSON.stringify(proposal), objectionId],
  );

describe('selecting the author’s edit or deletion of a comment', () => {
  it('makes the competing edit the next version and keeps the one it competed with', async () => {
    const found = await commentCase(s, 'edit');
    const version = await versionOf(found.cardId);
    const board = await boardRevisionOf(found.cardId);

    const { preview } = await decide(s, found.caseId, [select(found.objectionId)]);

    expect(await commentOf(found.commentId)).toMatchObject({
      currentVersionNo: 3,
      deleted: false,
    });
    expect((await commentOf(found.commentId)).bodies.slice(1)).toEqual([
      found.earlierText,
      found.proposedText,
    ]);
    const [resolution] = await resolutionsOf(found.cardId);
    expect(resolution).toMatchObject({
      commentId: found.commentId,
      attachmentId: null,
      closesAt: null,
      finality: 'NOT_APPLICABLE',
      fromVersion: version,
      toVersion: version + 1,
    });
    const [versionRow] = await testDb().prisma.$queryRaw<{ id: string; versionNo: number }[]>`
      SELECT id, version_no AS "versionNo" FROM comment_versions
       WHERE id = ${resolution?.commentVersionId ?? uuidv7()}::uuid`;
    expect(versionRow?.versionNo).toBe(3);
    expect(await finalityOf(found.target)).toEqual({
      finality: 'SUPERSEDED',
      supersededBy: resolution?.id,
    });
    expect(await versionOf(found.cardId)).toBe(version + 1);
    expect(await boardRevisionOf(found.cardId)).toBe(board + 1);
    // The impact names the comment, never its text.
    expect(effectsOf(preview)).toEqual([{ element: `COMMENT:${found.commentId}`, to: null }]);
    expect(JSON.stringify(preview)).not.toContain(found.proposedText);
  });

  it('deletes the comment and keeps every version when the competing deletion is selected', async () => {
    const found = await commentCase(s, 'delete');

    const { preview } = await decide(s, found.caseId, [select(found.objectionId)]);

    expect(await commentOf(found.commentId)).toMatchObject({ currentVersionNo: 2, deleted: true });
    expect((await commentOf(found.commentId)).bodies).toHaveLength(2);
    const [resolution] = await resolutionsOf(found.cardId);
    expect(resolution).toMatchObject({
      commentId: found.commentId,
      commentVersionId: null,
      finality: 'NOT_APPLICABLE',
      closesAt: null,
    });
    expect((await finalityOf(found.target)).finality).toBe('SUPERSEDED');
    expect(effectsOf(preview)).toEqual([{ element: `COMMENT:${found.commentId}`, to: 'DELETED' }]);
  });

  it('replaces a later edit of the same comment and shows it in the preview', async () => {
    const found = await commentCase(s, 'edit');
    const later = text();
    expectOk(
      await sendEdit(
        s.assignee,
        found.commentId,
        await commentBody(s.assignee, found.commentId, 2, { body: later }),
      ),
    );
    const laterChange = await changeIdOf(found.cardId, 'COMMENT_EDITED');
    expect(laterChange).not.toBe(found.target);

    await claimCase(s.owner, found.caseId);
    const { body, preview } = await readyToResolve(s.owner, found.caseId, [
      select(found.objectionId),
    ]);
    const outcome = (preview.impact as { outcomes: { supersedes: string[] }[] }).outcomes[0];
    expect(outcome?.supersedes).toEqual([laterChange]);
    expectOk(await resolveCase(s.owner, found.caseId, body));

    expect((await commentOf(found.commentId)).bodies.at(-1)).toBe(found.proposedText);
    expect((await finalityOf(laterChange)).finality).toBe('SUPERSEDED');
  });

  it('does not offer the selection against a deleted comment', async () => {
    const found = await commentCase(s, 'edit', 'delete');

    await claimCase(s.owner, found.caseId);
    const { body, preview } = await readyToResolve(s.owner, found.caseId, [
      { objectionId: found.objectionId, outcome: 'PRESERVE_SAVED' },
    ]);
    expect(
      (preview.objections as { allowedOutcomes: string[] }[]).map((o) => o.allowedOutcomes),
    ).toEqual([['PRESERVE_SAVED']]);
    const response = await resolveCase(s.owner, found.caseId, {
      ...body,
      operationId: uuidv7(),
      outcomes: [select(found.objectionId)],
    });
    expectError(response, 'RESOLUTION_NOT_APPLICABLE', 409);
    expect(await decisionsOf(found.caseId)).toBe(0);
    expect((await commentOf(found.commentId)).deleted).toBe(true);
  });

  it('refuses two selected proposals that write the same comment, as a validation error', async () => {
    const card = await preparedCard(s);
    const author = s.assignee;
    const first = await commentBody(author, card.commentId, 1, { body: text() });
    const second = await commentBody(author, card.commentId, 1, { body: text() });
    const third = await commentBody(author, card.commentId, 1, { body: text() });
    expectOk(await sendEdit(author, card.commentId, first));
    const one = expectCommentRecorded(await sendEdit(author, card.commentId, second));
    const two = expectCommentRecorded(await sendEdit(author, card.commentId, third));
    expect(two.caseId).toBe(one.caseId);

    await claimCase(s.owner, one.caseId);
    const response = await previewCase(s.owner, one.caseId, [
      select(one.objectionId),
      select(two.objectionId),
    ]);

    expectError(response, 'VALIDATION_ERROR', 400);
    expect(await decisionsOf(one.caseId)).toBe(0);
  });

  /** Both the preview and the confirmation refuse, and nothing the decision writes exists. */
  async function expectRefused(
    scene: DeletionScene,
    found: CommentCase,
    change: () => Promise<unknown>,
  ): Promise<void> {
    await claimCase(scene.owner, found.caseId);
    const outcomes = [select(found.objectionId)];
    const { body } = await readyToResolve(scene.owner, found.caseId, outcomes);
    const before = await commentOf(found.commentId);
    await change();
    const after = await commentOf(found.commentId);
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
    expect(await commentOf(found.commentId)).toEqual(after);
    expect(after.currentVersionNo).toBeGreaterThanOrEqual(before.currentVersionNo);
    expect((await finalityOf(found.target)).finality).toBe('UNDER_CASE');
  }

  it('refuses an edit once the author has deleted the comment', async () => {
    const scene = await deletionScene();
    const found = await commentCase(scene, 'edit');
    await expectRefused(scene, found, async () => {
      expectOk(
        await sendDelete(
          scene.assignee,
          found.commentId,
          await commentBody(scene.assignee, found.commentId, 2),
        ),
      );
    });
  });

  it('refuses an edit whose text the comment already has', async () => {
    const scene = await deletionScene();
    const found = await commentCase(scene, 'edit');
    await expectRefused(scene, found, async () => {
      expectOk(
        await sendEdit(
          scene.assignee,
          found.commentId,
          await commentBody(scene.assignee, found.commentId, 2, { body: found.proposedText }),
        ),
      );
    });
  });

  it('refuses a deletion once the comment is deleted', async () => {
    const scene = await deletionScene();
    const found = await commentCase(scene, 'delete');
    await expectRefused(scene, found, async () => {
      expectOk(
        await sendDelete(
          scene.assignee,
          found.commentId,
          await commentBody(scene.assignee, found.commentId, 2),
        ),
      );
    });
  });

  it('refuses a proposal whose author is not the comment’s author', async () => {
    const scene = await deletionScene();
    const found = await commentCase(scene, 'edit');
    await expectRefused(scene, found, () =>
      fixtureClient().query(
        'UPDATE dispute_objections SET submitted_by_user_id = $1 WHERE id = $2',
        [scene.owner.userId, found.objectionId],
      ),
    );
  });

  it('refuses a proposal whose author is no longer an effective member', async () => {
    const scene = await deletionScene();
    const found = await commentCase(scene, 'edit');
    await expectRefused(scene, found, () =>
      fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
        [scene.assignee.workspaceEpisodeId],
      ),
    );
  });

  it('refuses a proposal whose author no longer holds an assignment of the card', async () => {
    const scene = await deletionScene();
    const found = await commentCase(scene, 'edit');
    await expectRefused(scene, found, () =>
      fixtureClient().query('UPDATE cards SET assignee_user_id = $1 WHERE id = $2', [
        scene.otherOwner.userId,
        found.cardId,
      ]),
    );
  });

  it.each([
    ['a blank text', { command: 'comment.edit', expectedVersionNo: 1, body: '   ' }],
    ['no text', { command: 'comment.edit', expectedVersionNo: 1 }],
    ['an unknown field', { command: 'comment.edit', expectedVersionNo: 1, body: 'x', extra: 1 }],
    ['a wrong type', { command: 'comment.delete', expectedVersionNo: 'one' }],
  ])('refuses a stored proposal with %s', async (_name, proposal) => {
    const scene = await deletionScene();
    const found = await commentCase(scene, 'edit');
    await expectRefused(scene, found, () => setProposal(found.objectionId, proposal));
  });
});

/** A card with a file of the assignee, never started: the owner's removal is what the proposal competes with. */
interface FileCase {
  readonly card: PreparedCard;
  readonly caseId: string;
  readonly objectionId: string;
  readonly target: string;
}

const removeBody = (actor: Actor, cardId: string, version?: number) =>
  bodyFor(actor, cardId, {}, version);
const sendRemove = (actor: Actor, fileId: string, body: Record<string, unknown>) =>
  as(actor.token)
    .post(`/attachments/${fileId}/remove`)
    .send(body)
    .then((response) => response);

/**
 * The assignee reads the card with the file, the owner removes the file, and the assignee's
 * removal from the version they read becomes an objection against the owner's.
 */
async function removalCase(scene: DeletionScene): Promise<FileCase> {
  const card = await preparedCard(scene);
  const held = await removeBody(scene.assignee, card.cardId);
  expectOk(
    await sendRemove(scene.owner, card.attachmentId, await removeBody(scene.owner, card.cardId)),
  );
  const recorded = expectRecorded(await sendRemove(scene.assignee, card.attachmentId, held));
  return {
    card,
    caseId: recorded.caseId,
    objectionId: recorded.objectionId,
    target: await changeIdOf(card.cardId, 'ATTACHMENT_REMOVED'),
  };
}

interface FileRow {
  readonly state: string;
  readonly removedChangeId: string | null;
}

const fileOf = async (attachmentId: string): Promise<FileRow> => {
  const [row] = await testDb().prisma.$queryRaw<FileRow[]>`
    SELECT state::text AS state, removed_change_id AS "removedChangeId"
      FROM attachments WHERE id = ${attachmentId}::uuid`;
  if (row === undefined) throw new Error('No such file.');
  return row;
};

const cleanupKeys = (cardId: string) =>
  testDb().prisma.$queryRaw<{ key: string }[]>`
    SELECT idempotency_key AS key FROM jobs
     WHERE type = 'CLEAN_RETAINED_FILE'::job_type AND payload ->> 'cardId' = ${cardId}`;

const statusOf = async (cardId: string): Promise<string> => {
  const [row] = await testDb().prisma.$queryRaw<{ status: string }[]>`
    SELECT status::text AS status FROM cards WHERE id = ${cardId}::uuid`;
  return row?.status ?? '';
};

describe('selecting the removal of a file', () => {
  it('removes the file by the resolution change and queues the cleanup of the copy it retains', async () => {
    const found = await removalCase(s);
    const { cardId, attachmentId } = found.card;

    const { preview } = await decide(s, found.caseId, [select(found.objectionId)]);

    const [resolution] = await resolutionsOf(cardId);
    expect(await fileOf(attachmentId)).toEqual({
      state: 'REMOVED',
      removedChangeId: resolution?.id,
    });
    // The change names no file (ERD §2.3), and a resolution has no window to wait for.
    expect(resolution).toMatchObject({ attachmentId: null, closesAt: null });
    expect(await cleanupKeys(cardId)).toEqual([{ key: `CLEAN_RETAINED_FILE:${attachmentId}` }]);
    expect((await finalityOf(found.target)).finality).toBe('SUPERSEDED');
    expect(effectsOf(preview)).toEqual([{ element: `ATTACHMENT:${attachmentId}`, to: 'REMOVED' }]);
  });

  it('runs once the status change that locked the files is reverted', async () => {
    const card = await preparedCard(s);
    expectOk(
      await post(
        s.assignee,
        `/cards/${card.cardId}/start`,
        await removeBody(s.assignee, card.cardId),
      ),
    );
    const held = await removeBody(s.assignee, card.cardId);
    expectOk(
      await post(
        s.assignee,
        `/cards/${card.cardId}/submit`,
        await bodyFor(s.assignee, card.cardId, {
          workSummary: recordSecret(`Summary ${uuidv7()}`),
        }),
      ),
    );
    const recorded = expectRecorded(await sendRemove(s.assignee, card.attachmentId, held));
    const submitted = await changeIdOf(card.cardId, 'SUBMITTED');

    await decide(s, recorded.caseId, [select(recorded.objectionId)]);

    expect(await statusOf(card.cardId)).toBe('IN_PROGRESS');
    expect((await fileOf(card.attachmentId)).state).toBe('REMOVED');
    expect((await finalityOf(submitted)).finality).toBe('SUPERSEDED');
    const [resolution] = await resolutionsOf(card.cardId);
    expect((await fileOf(card.attachmentId)).removedChangeId).toBe(resolution?.id);
  });

  /** Both the preview and the confirmation refuse, and nothing the decision writes exists. */
  async function expectRefused(
    scene: DeletionScene,
    found: FileCase,
    change: () => Promise<unknown>,
  ): Promise<void> {
    await claimCase(scene.owner, found.caseId);
    const outcomes = [select(found.objectionId)];
    const { body } = await readyToResolve(scene.owner, found.caseId, outcomes);
    const before = await fileOf(found.card.attachmentId);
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
    expect(await resolutionsOf(found.card.cardId)).toEqual([]);
    expect(await fileOf(found.card.attachmentId)).toEqual(before);
    expect((await finalityOf(found.target)).finality).toBe('UNDER_CASE');
    expect(await cleanupKeys(found.card.cardId)).toEqual([]);
  }

  it('refuses two selected removals of the same file, as a validation error', async () => {
    const card = await preparedCard(s);
    const first = await removeBody(s.assignee, card.cardId);
    const second = await removeBody(s.assignee, card.cardId);
    expectOk(await sendRemove(s.owner, card.attachmentId, await removeBody(s.owner, card.cardId)));
    const one = expectRecorded(await sendRemove(s.assignee, card.attachmentId, first));
    const two = expectRecorded(await sendRemove(s.assignee, card.attachmentId, second));
    expect(two.caseId).toBe(one.caseId);

    await claimCase(s.owner, one.caseId);
    const response = await previewCase(s.owner, one.caseId, [
      select(one.objectionId),
      select(two.objectionId),
    ]);

    expectError(response, 'VALIDATION_ERROR', 400);
    expect(await decisionsOf(one.caseId)).toBe(0);
  });

  it('refuses a removal by someone who neither owns the workspace nor uploaded the file', async () => {
    const scene = await deletionScene();
    const found = await removalCase(scene);
    await expectRefused(scene, found, () =>
      fixtureClient().query(
        'UPDATE dispute_objections SET submitted_by_user_id = $1 WHERE id = $2',
        [scene.reviewer.userId, found.objectionId],
      ),
    );
  });

  it('refuses a removal whose author is no longer an effective member', async () => {
    const scene = await deletionScene();
    const found = await removalCase(scene);
    await expectRefused(scene, found, () =>
      fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
        [scene.assignee.workspaceEpisodeId],
      ),
    );
  });

  it('refuses a removal by the uploader once they no longer hold an assignment of the card', async () => {
    const scene = await deletionScene();
    const found = await removalCase(scene);
    await expectRefused(scene, found, () =>
      fixtureClient().query('UPDATE cards SET assignee_user_id = $1 WHERE id = $2', [
        scene.otherOwner.userId,
        found.card.cardId,
      ]),
    );
  });

  it('refuses a removal while an assignment of the card is on hold', async () => {
    const scene = await deletionScene();
    const found = await removalCase(scene);
    await expectRefused(scene, found, () =>
      fixtureClient().query(
        `UPDATE workspace_memberships SET status = 'DEACTIVATED', deactivated_at = now() WHERE id = $1`,
        [scene.reviewer.workspaceEpisodeId],
      ),
    );
  });

  it('refuses a removal once the card is in a status that takes no files', async () => {
    const scene = await deletionScene();
    const found = await removalCase(scene);
    // The open case freezes the card's commands, so the status is set directly.
    await expectRefused(scene, found, () =>
      fixtureClient().query("UPDATE cards SET status = 'IN_REVIEW' WHERE id = $1", [
        found.card.cardId,
      ]),
    );
  });

  it('refuses a removal of a file that the revert takes away', async () => {
    const scene = await deletionScene();
    const card = await preparedCard(scene);
    const held = await removeBody(scene.assignee, card.cardId);
    expectOk(
      await post(
        scene.assignee,
        `/cards/${card.cardId}/attachments`,
        await bodyFor(scene.assignee, card.cardId, { uploadAttemptId: card.uploadAttemptId }),
      ),
    );
    const recorded = expectRecorded(await sendRemove(scene.assignee, card.uploadAttemptId, held));
    const found: FileCase = {
      card: { ...card, attachmentId: card.uploadAttemptId },
      caseId: recorded.caseId,
      objectionId: recorded.objectionId,
      target: await changeIdOf(card.cardId, 'ATTACHMENT_ADDED'),
    };
    await claimCase(scene.owner, found.caseId);
    for (const response of [
      await previewCase(scene.owner, found.caseId, [select(found.objectionId)]),
      await resolveCase(scene.owner, found.caseId, {
        operationId: uuidv7(),
        caseRevision: 1,
        outcomes: [select(found.objectionId)],
        reason: recordSecret(`Reason ${uuidv7()}`),
        confirmedImpact: { outcomes: [] },
      }),
    ]) {
      expectError(response, 'RESOLUTION_NOT_APPLICABLE', 409);
    }
    expect(await decisionsOf(found.caseId)).toBe(0);
    expect((await fileOf(card.uploadAttemptId)).state).toBe('ACTIVE');
    expect(await resolutionsOf(card.cardId)).toEqual([]);
  });

  it.each([
    ['no file', () => ({ command: 'attachment.remove', expectedVersion: 0 })],
    [
      'a file that is not an ID',
      () => ({ command: 'attachment.remove', expectedVersion: 0, attachmentId: 'x' }),
    ],
    [
      'an unknown field',
      (id: string) => ({
        command: 'attachment.remove',
        expectedVersion: 0,
        attachmentId: id,
        extra: 1,
      }),
    ],
    [
      'a wrong version type',
      (id: string) => ({
        command: 'attachment.remove',
        expectedVersion: 'zero',
        attachmentId: id,
      }),
    ],
  ])('refuses a stored proposal with %s', async (_name, proposal) => {
    const scene = await deletionScene();
    const found = await removalCase(scene);
    await expectRefused(scene, found, () =>
      setProposal(found.objectionId, proposal(found.card.attachmentId)),
    );
  });
});

describe('the commands that are not offered for selection', () => {
  it('offers only keeping the saved result for the finalization of an upload', async () => {
    const card = await preparedCard(s);
    const held = await bodyFor(s.assignee, card.cardId, { uploadAttemptId: card.uploadAttemptId });
    expectOk(
      await post(
        s.assignee,
        `/cards/${card.cardId}/attachments`,
        await bodyFor(s.assignee, card.cardId, { uploadAttemptId: card.uploadAttemptId }),
      ),
    );
    const recorded = expectRecorded(
      await post(s.assignee, `/cards/${card.cardId}/attachments`, held),
    );

    await claimCase(s.owner, recorded.caseId);
    const { body, preview } = await readyToResolve(s.owner, recorded.caseId, [
      { objectionId: recorded.objectionId, outcome: 'PRESERVE_SAVED' },
    ]);
    expect(
      (preview.objections as { allowedOutcomes: string[] }[]).map((o) => o.allowedOutcomes),
    ).toEqual([['PRESERVE_SAVED']]);
    const response = await resolveCase(s.owner, recorded.caseId, {
      ...body,
      operationId: uuidv7(),
      outcomes: [select(recorded.objectionId)],
    });
    expectError(response, 'RESOLUTION_NOT_APPLICABLE', 409);
    expect(await decisionsOf(recorded.caseId)).toBe(0);
  });
});
