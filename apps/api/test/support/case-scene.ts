// The scenes of the decision specs (FR-30, System Design §4.5): a card, a case opened through the
// API, a handler, and the preview and confirmation bodies that a handler sends. Everything goes
// through the real commands, so the rows are the ones the API writes.
//
//   const s = await deletionScene();
//   const scene = await conflictCase(s);                    // the owner's cancel conflicts with the start
//   await claimCase(s.owner, scene.caseId);
//   const { body } = await readyToResolve(s.owner, scene.caseId);
//   await resolveCase(s.owner, scene.caseId, body);          // 200
import type { Response } from 'supertest';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { type DeletionScene, bodyFor, dataOf, versionOf } from './deletion-scene';
import { as, expectRecorded, recordSecret, testDb } from './governance-app';

export interface Actor {
  readonly token: string;
  readonly userId: string;
}

export const post = (actor: Actor, path: string, body: object): Promise<Response> =>
  as(actor.token)
    .post(path)
    .send(body)
    .then((response) => response);

export function expectOk(response: Response): Response {
  expect(response.status).toBe(200);
  return response;
}

/** A card of the scene's board, assigned to its assignee and reviewer, at version 0. */
export async function createCard(s: DeletionScene): Promise<string> {
  const response = await post(s.owner, `/boards/${s.boardId}/cards`, {
    operationId: uuidv7(),
    title: recordSecret(`Card ${uuidv7()}`),
    assigneeUserId: s.assignee.userId,
    reviewerUserId: s.reviewer.userId,
  });
  return dataOf(expectOk(response)).cardId as string;
}

export interface CaseScene {
  readonly cardId: string;
  readonly caseId: string;
  /** The assignee's start, which the owner's cancel conflicts with. */
  readonly targetChangeId: string;
  /** The owner's conflict proposal. */
  readonly objectionId: string;
}

/**
 * The assignee starts the card and the owner cancels it from the version before the start: the
 * cancel conflicts with the start and becomes an objection of a new case, nobody handles yet.
 */
export async function conflictCase(s: DeletionScene, cardId?: string): Promise<CaseScene> {
  const id = cardId ?? (await createCard(s));
  const base = await versionOf(id);
  expectOk(await post(s.assignee, `/cards/${id}/start`, await bodyFor(s.assignee, id)));
  const answer = expectRecorded(
    await post(
      s.owner,
      `/cards/${id}/cancel`,
      await bodyFor(s.owner, id, { reason: recordSecret(`Reason ${uuidv7()}`) }, base),
    ),
  );
  const [target] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes WHERE card_id = ${id}::uuid AND change_type = 'STARTED'`;
  if (target === undefined) throw new Error('The scene has no start change.');
  return {
    cardId: id,
    caseId: answer.caseId,
    targetChangeId: target.id,
    objectionId: answer.objectionId,
  };
}

/** A manual dispute of `actor` against a change of the card; joins the open case or opens one. */
export async function manualDispute(
  actor: Actor,
  cardId: string,
  targetChangeId: string,
): Promise<{ caseId: string; objectionId: string }> {
  return expectRecorded(
    await post(actor, `/cards/${cardId}/disputes`, {
      operationId: uuidv7(),
      targetChangeId,
      reason: recordSecret(`Reason ${uuidv7()}`),
      expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
    }),
  );
}

export async function claimCase(actor: Actor, caseId: string): Promise<void> {
  expectOk(await post(actor, `/cases/${caseId}/claim`, { operationId: uuidv7() }));
}

/** The case's objections in registration order, each with the outcome `outcome`. */
export async function outcomesFor(
  caseId: string,
  outcome: 'PRESERVE_SAVED' | 'SELECT_PROPOSAL' | 'GRANT_CORRECTION' = 'PRESERVE_SAVED',
): Promise<{ objectionId: string; outcome: string }[]> {
  const rows = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM dispute_objections WHERE case_id = ${caseId}::uuid ORDER BY registered_at, id`;
  return rows.map((row) => ({ objectionId: row.id, outcome }));
}

export const previewCase = (actor: Actor, caseId: string, outcomes: object[]): Promise<Response> =>
  post(actor, `/cases/${caseId}/preview`, { outcomes });

export const resolveCase = (actor: Actor, caseId: string, body: object): Promise<Response> =>
  post(actor, `/cases/${caseId}/resolve`, body);

export interface ResolveBody {
  readonly operationId: string;
  readonly caseRevision: number;
  readonly outcomes: object[];
  readonly reason: string;
  readonly confirmedImpact: unknown;
}

/** What the handler's preview showed, and the confirmation body built from it. */
export async function readyToResolve(
  handler: Actor,
  caseId: string,
  outcomes?: object[],
): Promise<{ body: ResolveBody; preview: Record<string, unknown> }> {
  const chosen = outcomes ?? (await outcomesFor(caseId));
  const preview = dataOf(expectOk(await previewCase(handler, caseId, chosen)));
  return {
    preview,
    body: {
      operationId: uuidv7(),
      caseRevision: preview.caseRevision as number,
      outcomes: chosen,
      reason: recordSecret(`Reason ${uuidv7()}`),
      confirmedImpact: preview.impact,
    },
  };
}
