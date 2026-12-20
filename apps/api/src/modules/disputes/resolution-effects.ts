import type { AssignmentRole, CardStatus, ImpactEffect } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { Prisma } from '../../generated/prisma/client';
import { closeGap, endOfColumn } from '../cards/card-placement';
import { effectiveMembers, invalidRoles } from '../cards/card-policy';
import {
  type LaterChange,
  overlappingChanges,
  readChanges,
  type WriteElement,
} from '../cards/card-staleness';
import type { PolicyDb } from '../organizations/access';
import { type ProposalInput, planProposal, proposalWrites } from './resolution-proposals';

// What a decision that grants a correction does to the card (FR-30, System Design §4.5): it
// reverts the challenged change to the values the history holds from before it, as one
// RESOLUTION_APPLIED change that has no dispute window. Planning reads rows and writes nothing,
// so the preview and the confirmation compute the same plan over the same rows and the
// confirmation can compare what the handler saw with what it would write; applying writes the plan
// under the closure's locks.
//
//   const plan = await planRevert(tx, context, state, targetChangeId, proposals);   // reads only
//   const { changeId, version } = await applyRevert(tx, plan, { ... });             // writes
//
// A selected proposal is planned on the card the revert leaves and written in the same change
// (resolution-proposals.ts); a comment change has no revert, so the proposal alone replaces it. A refusal is 409 RESOLUTION_NOT_APPLICABLE on `body.outcomes`: a
// stored refusal names a field, never an objection (the receipt holds no input).

/**
 * The status each revertable status change goes back to. The revision indicator goes back to what
 * the history held before the change (`'HISTORY'`), except for an overturned approval or
 * completion, which goes back for rework with the indicator on (FR-30); a later completion then
 * gets its own instant (AC-44). A created card, a comment and a resolution cannot be reverted.
 */
const STATUS_REVERT: Readonly<
  Record<
    string,
    { readonly to: CardStatus | 'FROM'; readonly revisionRequested: boolean | 'HISTORY' }
  >
> = {
  STARTED: { to: 'TO_DO', revisionRequested: 'HISTORY' },
  SUBMITTED: { to: 'IN_PROGRESS', revisionRequested: 'HISTORY' },
  COMPLETED: { to: 'IN_PROGRESS', revisionRequested: true },
  APPROVED: { to: 'IN_PROGRESS', revisionRequested: true },
  REVIEW_STARTED: { to: 'AWAITING_REVIEW', revisionRequested: 'HISTORY' },
  REVISION_REQUESTED: { to: 'IN_REVIEW', revisionRequested: 'HISTORY' },
  CANCELLED: { to: 'FROM', revisionRequested: 'HISTORY' },
};

const OTHER_REVERTIBLE = [
  'METADATA_EDITED',
  'ASSIGNMENT_REPLACED',
  'ATTACHMENT_ADDED',
  'ATTACHMENT_REMOVED',
  'DELETION_REQUESTED',
];

/** Whether a decision may grant a correction to a change of this type. */
export const isRevertible = (changeType: string): boolean =>
  changeType in STATUS_REVERT || OTHER_REVERTIBLE.includes(changeType);

/**
 * A comment change has no revert (the design only lets it stand, FR-30), but a competing
 * proposal against it can be selected: the proposal runs on the comment as it stands.
 */
export const isCommentChange = (changeType: string): boolean =>
  changeType === 'COMMENT_EDITED' || changeType === 'COMMENT_DELETED';

/** The card the plan is made for, as the closure locked it. */
export interface PlanContext {
  readonly cardId: string;
  readonly workspaceId: string;
  readonly reviewRequired: boolean;
  readonly maxActiveFiles: number;
}

/**
 * What the outcomes planned so far leave behind: the status, which a selected proposal is judged
 * against; the active files, so two restores together respect the cap; and the holders with the
 * roles a restore put back, so the holders are judged together once every outcome is planned
 * (`requireValidRestores`).
 */
export interface PlanState {
  status: CardStatus;
  activeFiles: number;
  assigneeUserId: string;
  reviewerUserId: string | null;
  readonly restoredRoles: Set<AssignmentRole>;
}

/** The state of the card before any outcome is planned. */
export async function startState(db: PolicyDb, cardId: string): Promise<PlanState> {
  const [card] = await db.$queryRaw<
    {
      status: CardStatus;
      assigneeUserId: string;
      reviewerUserId: string | null;
      activeFiles: number;
    }[]
  >`
    SELECT c.status::text AS status, c.assignee_user_id AS "assigneeUserId",
           c.reviewer_user_id AS "reviewerUserId",
           (SELECT count(*)::integer FROM attachments a
             WHERE a.card_id = c.id AND a.state = 'ACTIVE') AS "activeFiles"
      FROM cards c WHERE c.id = ${cardId}::uuid`;
  if (card === undefined) throw notApplicable();
  return { ...card, restoredRoles: new Set() };
}

/** The writes of a revert or of a proposal, as `applyRevert` makes them. */
export type RevertStep =
  | {
      readonly kind: 'STATUS';
      readonly to: CardStatus;
      readonly revisionRequested: boolean;
      /** A completion or an approval settles the card as DONE, a cancellation as CANCELLED. */
      readonly settles?: 'DONE' | 'CANCELLED' | null;
    }
  | {
      readonly kind: 'METADATA';
      readonly fields: readonly { readonly field: string; readonly value: string | null }[];
    }
  | { readonly kind: 'ASSIGNMENT'; readonly role: AssignmentRole; readonly userId: string }
  | { readonly kind: 'FILE'; readonly attachmentId: string; readonly to: 'ACTIVE' | 'REMOVED' }
  | { readonly kind: 'DELETION'; readonly requestId: string }
  | { readonly kind: 'COMMENT_EDIT'; readonly commentId: string; readonly body: string }
  | { readonly kind: 'COMMENT_DELETE'; readonly commentId: string };

/** The revert of one challenged change: what it shows the handler and what it writes. */
export interface RevertPlan {
  readonly targetChangeId: string;
  /** The challenged change's place in the card's history: outcomes apply oldest first. */
  readonly sequence: bigint;
  readonly effects: ImpactEffect[];
  /** The later changes the revert replaces, oldest first. */
  readonly supersedes: string[];
  /** The write-set elements the revert writes, for the check between two outcomes of a case. */
  readonly writes: readonly WriteElement[];
  /** The revert, then what the selected proposals add; at most one status write. */
  readonly steps: readonly RevertStep[];
}

/** What a selected proposal adds to the revert. */
export interface ProposalPlan {
  readonly steps: RevertStep[];
  readonly effects: ImpactEffect[];
  readonly writes: WriteElement[];
}

const notApplicable = (): ApiException =>
  new ApiException('RESOLUTION_NOT_APPLICABLE', 'body.outcomes');

/** Finalities of a later change that a decision may replace; any other is settled (FR-30). */
const REPLACEABLE: readonly string[] = ['OPEN', 'UNDER_CASE'];

/**
 * Plans the revert of the challenged change `targetChangeId` of the card, or throws 409
 * RESOLUTION_NOT_APPLICABLE: the change type has no revert, the file is gone or the card would
 * hold more than `maxActiveFiles`, the deletion request is not pending, or a later change that
 * overlaps the revert is already final or resolved, or is a resolution (FR-30: no overturning
 * another settled matter). Every later change that wrote an element the revert writes, a later
 * status change after a reverted status change included, is replaced. Reads only; `state` is
 * advanced by the file and holder effects, and the caller judges the restored holders once all
 * outcomes are planned (`requireValidRestores`).
 */
export async function planRevert(
  db: PolicyDb,
  context: PlanContext,
  state: PlanState,
  targetChangeId: string,
  proposals: readonly ProposalInput[] = [],
): Promise<RevertPlan> {
  const [position] = await db.$queryRaw<{ sequence: bigint }[]>`
    SELECT sequence FROM card_changes
     WHERE id = ${targetChangeId}::uuid AND card_id = ${context.cardId}::uuid`;
  const [target] = await readChanges(
    db,
    Prisma.sql`ch.id = ${targetChangeId}::uuid`,
    new Date().toISOString(),
  );
  if (position === undefined || target === undefined) throw notApplicable();

  // A comment change is replaced by the selected proposal alone: there is nothing to revert.
  const comment = isCommentChange(target.changeType);
  if (comment && proposals.length === 0) throw notApplicable();
  const reverted = comment ? null : await stepOf(db, context, state, target, position.sequence);
  let steps: RevertStep[] = reverted === null ? [] : [reverted.step];
  let effects = reverted?.effects ?? [];
  const writes = new Set<WriteElement>(reverted?.writes ?? []);
  // The proposals run in registration order, each on the card the steps before it leave, and
  // none may write an element another proposal of the group writes (a revert and a proposal may:
  // the proposal is the correction's replacement value). That is judged on the write sets before
  // any proposal is run: the second of two proposals for one element would otherwise be refused
  // as not applicable on the result of the first, which answers a different error.
  const claimed = new Set<WriteElement>();
  for (const input of proposals) {
    for (const element of proposalWrites(input.proposal, target.commentId) ?? []) {
      if (claimed.has(element)) throw new ApiException('VALIDATION_ERROR', 'body.outcomes');
      claimed.add(element);
    }
  }
  // A proposal for a status step is judged on the status the card had before the challenged status
  // change: reverting an approval leaves the card in progress, but the competing request for a
  // revision was made from review, and its result is the same card.
  const subject = {
    origin: target.changeType in STATUS_REVERT ? target.fromStatus : null,
    commentId: target.commentId,
  };
  for (const input of proposals) {
    const next = await planProposal(db, context, state, steps, input, subject);
    for (const element of next.writes) writes.add(element);
    const replaces = next.effects.some(({ element }) => element === 'STATUS');
    effects = [
      ...effects.filter(
        ({ element }) =>
          !next.effects.some((effect) => effect.element === element) &&
          !(replaces && element === 'REVISION_REQUESTED'),
      ),
      ...next.effects,
    ];
    const status = next.steps.some((step) => step.kind === 'STATUS');
    steps = [...steps.filter((step) => !(status && step.kind === 'STATUS')), ...next.steps];
  }
  const later = await readChanges(
    db,
    Prisma.sql`ch.card_id = ${context.cardId}::uuid AND ch.sequence > ${position.sequence}`,
    new Date().toISOString(),
  );
  const overlapping = overlappingChanges(later, [...writes]).filter(
    (change) => change.finality !== 'SUPERSEDED',
  );
  if (overlapping.some((change) => !REPLACEABLE.includes(change.finality))) throw notApplicable();
  return {
    targetChangeId,
    sequence: position.sequence,
    effects,
    supersedes: overlapping.map((change) => change.id),
    writes: [...writes],
    steps,
  };
}

async function stepOf(
  db: PolicyDb,
  context: PlanContext,
  state: PlanState,
  target: LaterChange,
  sequence: bigint,
): Promise<{ step: RevertStep; effects: ImpactEffect[]; writes: readonly WriteElement[] }> {
  const status = STATUS_REVERT[target.changeType];
  if (status !== undefined) {
    const to = status.to === 'FROM' ? target.fromStatus : status.to;
    if (to === null) throw notApplicable();
    const revisionRequested =
      status.revisionRequested === 'HISTORY'
        ? await revisionRequestedBefore(db, context.cardId, sequence)
        : status.revisionRequested;
    state.status = to;
    return {
      step: { kind: 'STATUS', to, revisionRequested },
      effects: [
        { element: 'STATUS', to },
        ...(revisionRequested ? [{ element: 'REVISION_REQUESTED', to: 'true' }] : []),
      ],
      writes: ['STATUS'],
    };
  }
  switch (target.changeType) {
    case 'METADATA_EDITED': {
      const fields = target.fieldValues
        .map(({ field, before }) => ({ field, value: before }))
        .sort(byField);
      if (fields.length === 0) throw notApplicable();
      return {
        step: { kind: 'METADATA', fields },
        effects: fields.map(({ field }) => ({ element: field, to: null })),
        writes: fields.map(({ field }) => field as WriteElement),
      };
    }
    case 'ASSIGNMENT_REPLACED': {
      const replaced = target.replaced[0];
      if (replaced === undefined) throw notApplicable();
      if (replaced.role === 'ASSIGNEE') state.assigneeUserId = replaced.previousUserId;
      else state.reviewerUserId = replaced.previousUserId;
      state.restoredRoles.add(replaced.role);
      return {
        step: { kind: 'ASSIGNMENT', role: replaced.role, userId: replaced.previousUserId },
        effects: [{ element: replaced.role, to: replaced.previousUserId }],
        writes: [replaced.role],
      };
    }
    case 'ATTACHMENT_ADDED':
    case 'ATTACHMENT_REMOVED':
      return fileStep(db, context, state, target);
    case 'DELETION_REQUESTED': {
      const [request] = await db.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status::text AS status FROM card_deletion_requests
         WHERE change_id = ${target.id}::uuid`;
      if (request?.status !== 'PENDING') throw notApplicable();
      return {
        step: { kind: 'DELETION', requestId: request.id },
        effects: [{ element: 'DELETION_REQUEST', to: 'REJECTED' }],
        writes: [],
      };
    }
    default:
      throw notApplicable();
  }
}

const byField = (a: { field: string }, b: { field: string }): number =>
  a.field < b.field ? -1 : a.field > b.field ? 1 : 0;

/**
 * Whether the revision indicator stood on just before the change at `sequence`: the latest status
 * change before it decides. A resolution wrote the indicator itself, and its decision recorded
 * what it wrote: the indicator is on exactly when the effects of its outcome name it, so an
 * earlier resolution is read the same way however many came before, and whichever revert or
 * proposal wrote it.
 */
async function revisionRequestedBefore(
  db: PolicyDb,
  cardId: string,
  sequence: bigint,
): Promise<boolean> {
  const [previous] = await db.$queryRaw<{ id: string; changeType: string }[]>`
    SELECT id, change_type::text AS "changeType" FROM card_changes
     WHERE card_id = ${cardId}::uuid AND sequence < ${sequence} AND to_status IS NOT NULL
     ORDER BY sequence DESC LIMIT 1`;
  if (previous === undefined) return false;
  if (previous.changeType === 'REVISION_REQUESTED') return true;
  if (previous.changeType !== 'RESOLUTION_APPLIED') return false;
  const [written] = await db.$queryRaw<{ on: boolean }[]>`
    SELECT EXISTS (
             SELECT 1
               FROM jsonb_array_elements(d.confirmed_impact -> 'outcomes') AS item,
                    jsonb_array_elements(item -> 'resultingChange' -> 'effects') AS effect
              WHERE item ->> 'objectionId' = o.objection_id::text
                AND effect ->> 'element' = 'REVISION_REQUESTED') AS "on"
      FROM dispute_objection_outcomes o JOIN dispute_decisions d ON d.id = o.decision_id
     WHERE o.resulting_change_id = ${previous.id}::uuid LIMIT 1`;
  return written?.on === true;
}

/**
 * Every holder a restore put back must be valid for its role in the card the decision leaves
 * (FR-20): two restores that are each valid alone can together make one member both assignee and
 * reviewer. 409 RESOLUTION_NOT_APPLICABLE otherwise.
 */
export async function requireValidRestores(
  db: PolicyDb,
  context: PlanContext,
  state: PlanState,
): Promise<void> {
  if (state.restoredRoles.size === 0) return;
  const members = await effectiveMembers(db, context.workspaceId);
  const invalid = invalidRoles(members, context.reviewRequired, {
    assigneeUserId: state.assigneeUserId,
    reviewerUserId: state.reviewerUserId,
  });
  if (invalid.some((role) => state.restoredRoles.has(role))) throw notApplicable();
}

/** An added file is removed again, a removed file is restored while a slot is free (FR-22). */
async function fileStep(
  db: PolicyDb,
  context: PlanContext,
  state: PlanState,
  target: LaterChange,
): Promise<{ step: RevertStep; effects: ImpactEffect[]; writes: readonly WriteElement[] }> {
  const attachmentId = target.attachmentId;
  if (attachmentId === null) throw notApplicable();
  const [file] = await db.$queryRaw<{ state: string; removedChangeId: string | null }[]>`
    SELECT state::text AS state, removed_change_id AS "removedChangeId"
      FROM attachments WHERE id = ${attachmentId}::uuid AND card_id = ${context.cardId}::uuid`;
  if (file === undefined || file.state === 'PURGED') throw notApplicable();
  let to: 'ACTIVE' | 'REMOVED';
  if (target.changeType === 'ATTACHMENT_ADDED') {
    to = 'REMOVED';
    if (file.state === 'ACTIVE') state.activeFiles -= 1;
  } else {
    // Only the removal that still holds the file can be reverted.
    if (file.state !== 'REMOVED' || file.removedChangeId !== target.id) throw notApplicable();
    if (state.activeFiles + 1 > context.maxActiveFiles) throw notApplicable();
    to = 'ACTIVE';
    state.activeFiles += 1;
  }
  const element: WriteElement = `ATTACHMENT:${attachmentId}`;
  return {
    step: { kind: 'FILE', attachmentId, to },
    effects: [{ element, to }],
    writes: [element],
  };
}

/** What `applyRevert` needs besides the plan. */
export interface ApplyInput {
  readonly cardId: string;
  readonly boardId: string;
  readonly actorUserId: string;
  readonly decisionId: string;
  /**
   * The card's version before this change; the change makes it one higher unless it only writes
   * comments.
   */
  readonly version: number;
  readonly at: Prisma.Sql;
}

/**
 * Writes the plan as the card's next change, a RESOLUTION_APPLIED one: it carries the decision, no
 * dispute window and finality `NOT_APPLICABLE` (FR-30: a resolution starts no appeal window), and
 * it names no file (ERD §2.3 `attachmentId` is for the file's own add and remove). Applies the
 * revert, marks the challenged change and every later change it replaces `SUPERSEDED` by it, and
 * advances the card's version, unless the plan only writes a comment. The caller holds the board and card rows FOR UPDATE, which also
 * keeps every other writer of the card's files out. Returns the change ID and the new version.
 */
export async function applyRevert(
  tx: Prisma.TransactionClient,
  plan: RevertPlan,
  input: ApplyInput,
): Promise<{ changeId: string; version: number }> {
  const { cardId, boardId, at } = input;
  const [card] = await tx.$queryRaw<{ status: CardStatus; columnPosition: number }[]>`
    SELECT status::text AS status, column_position AS "columnPosition"
      FROM cards WHERE id = ${cardId}::uuid`;
  if (card === undefined) throw new Error('The locked card was not read back.');
  // A comment is not core card data (ERD §2.3 `cards.version`, System Design D-22): a plan that
  // only writes one leaves the version, as a comment command does.
  const commentOnly =
    plan.steps.length > 0 &&
    plan.steps.every((step) => step.kind === 'COMMENT_EDIT' || step.kind === 'COMMENT_DELETE');
  const version = commentOnly ? input.version : input.version + 1;
  const toStatus = plan.steps.find((step) => step.kind === 'STATUS')?.to ?? null;

  // A resolution that edits or deletes a comment names it (ERD §2.3); the new version of an edit
  // is inserted below, and the foreign key from the change is deferred to the commit.
  const commented = plan.steps.find(
    (step): step is Extract<RevertStep, { kind: 'COMMENT_EDIT' | 'COMMENT_DELETE' }> =>
      step.kind === 'COMMENT_EDIT' || step.kind === 'COMMENT_DELETE',
  );
  const commentId = commented?.commentId ?? null;
  const commentVersionId = commented?.kind === 'COMMENT_EDIT' ? uuidv7() : null;

  const changeId = uuidv7();
  await tx.$executeRaw`
    INSERT INTO card_changes (id, card_id, sequence, change_type, actor_user_id, decision_id,
                              from_status, to_status, base_card_version, resulting_card_version,
                              comment_id, comment_version_id,
                              persisted_at, dispute_closes_at, finality, created_at)
    SELECT ${changeId}::uuid, ${cardId}::uuid, MAX(sequence) + 1, 'RESOLUTION_APPLIED',
           ${input.actorUserId}::uuid, ${input.decisionId}::uuid,
           ${toStatus === null ? null : card.status}::card_status, ${toStatus}::card_status,
           ${input.version}, ${version}, ${commentId}::uuid, ${commentVersionId}::uuid,
           ${at}, NULL, 'NOT_APPLICABLE', ${at}
      FROM card_changes WHERE card_id = ${cardId}::uuid`;

  for (const step of plan.steps) {
    switch (step.kind) {
      case 'STATUS':
        await tx.$executeRaw`
        UPDATE cards
           SET status = ${step.to}::card_status,
               column_position = CASE WHEN status = ${step.to}::card_status THEN column_position
                                      ELSE ${endOfColumn(boardId, step.to)} END,
               revision_requested = ${step.revisionRequested},
               first_started_at = CASE WHEN ${step.to !== 'TO_DO' && step.to !== 'CANCELLED'}
                                       THEN COALESCE(first_started_at, ${at})
                                       ELSE first_started_at END,
               effective_completed_at = CASE WHEN ${step.settles === 'DONE'} THEN ${at}
                                             ELSE NULL END,
               outcome_change_id = CASE WHEN ${step.settles != null} THEN ${changeId}::uuid
                                        ELSE NULL END
         WHERE id = ${cardId}::uuid`;
        if (card.status !== step.to) {
          await closeGap(tx, boardId, card.status, card.columnPosition);
        }
        break;
      case 'METADATA': {
        const changed = (field: string) => step.fields.some((item) => item.field === field);
        const value = (field: string) => step.fields.find((item) => item.field === field)?.value;
        await tx.$executeRaw`
        UPDATE cards
           SET title = CASE WHEN ${changed('TITLE')} THEN ${value('TITLE') ?? null} ELSE title END,
               description = CASE WHEN ${changed('DESCRIPTION')} THEN ${value('DESCRIPTION') ?? null}
                                  ELSE description END,
               due_at = CASE WHEN ${changed('DUE_AT')} THEN ${value('DUE_AT') ?? null}::timestamptz
                             ELSE due_at END,
               priority = CASE WHEN ${changed('PRIORITY')}
                               THEN ${value('PRIORITY') ?? null}::card_priority ELSE priority END
         WHERE id = ${cardId}::uuid`;
        break;
      }
      case 'ASSIGNMENT':
        await tx.$executeRaw`
        UPDATE cards
           SET assignee_user_id = CASE WHEN ${step.role === 'ASSIGNEE'} THEN ${step.userId}::uuid
                                       ELSE assignee_user_id END,
               reviewer_user_id = CASE WHEN ${step.role === 'REVIEWER'} THEN ${step.userId}::uuid
                                       ELSE reviewer_user_id END
         WHERE id = ${cardId}::uuid`;
        break;
      case 'FILE':
        await tx.$executeRaw`
        UPDATE attachments
           SET state = ${step.to}::attachment_state,
               removed_change_id = CASE WHEN ${step.to === 'REMOVED'} THEN ${changeId}::uuid
                                        ELSE NULL END
         WHERE id = ${step.attachmentId}::uuid`;
        break;
      case 'DELETION':
        await tx.$executeRaw`
        UPDATE card_deletion_requests
           SET status = 'REJECTED', rejected_by_decision_id = ${input.decisionId}::uuid
         WHERE id = ${step.requestId}::uuid AND status = 'PENDING'`;
        break;
      case 'COMMENT_EDIT':
        await tx.$executeRaw`
        WITH bumped AS (
          UPDATE comments SET current_version_no = current_version_no + 1
           WHERE id = ${step.commentId}::uuid
          RETURNING id, current_version_no)
        INSERT INTO comment_versions (id, comment_id, version_no, body, created_at)
        SELECT ${commentVersionId}::uuid, id, current_version_no, ${step.body}, ${at} FROM bumped`;
        break;
      case 'COMMENT_DELETE':
        await tx.$executeRaw`
        UPDATE comments SET deleted_at = ${at} WHERE id = ${step.commentId}::uuid`;
        break;
    }
  }

  await tx.$executeRaw`
    UPDATE card_changes SET finality = 'SUPERSEDED', superseded_by_change_id = ${changeId}::uuid
     WHERE id = ANY(${[plan.targetChangeId, ...plan.supersedes]}::uuid[])
       AND finality IN ('OPEN', 'UNDER_CASE')`;
  if (!commentOnly) {
    await tx.$executeRaw`
      UPDATE cards SET version = ${version}, updated_at = ${at} WHERE id = ${cardId}::uuid`;
  }
  return { changeId, version };
}
