import {
  type AssignmentRole,
  type CardStatus,
  type CardMetadataEditRequest,
  type CardReplaceAssignmentRequest,
  cardCancelRequestSchema,
  cardMetadataEditRequestSchema,
  cardReplaceAssignmentRequestSchema,
  cardRevisionRequestSchema,
  cardSubmissionRequestSchema,
  cardTransitionRequestSchema,
  deleteCommentRequestSchema,
  editCommentRequestSchema,
  removeAttachmentRequestSchema,
} from '@workaholyx/contracts';
import { z } from 'zod';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { EDITABLE, metadataOf, metadataValues, sentFields } from '../cards/card-metadata.service';
import { effectiveMembers, FINISHED, heldRolesOf, invalidRoles } from '../cards/card-policy';
import {
  attachmentElement,
  COMMAND_WRITE_SETS,
  commentElement,
  type WriteElement,
} from '../cards/card-staleness';
import { TRANSITIONS, type TransitionCommand } from '../cards/card-workflow.service';
import { takesFiles } from '../discussion/discussion-policy';
import type { PolicyDb } from '../organizations/access';
import type { PlanContext, PlanState, ProposalPlan, RevertStep } from './resolution-effects';

// The competing command of a conflict proposal, run on the card a granted selection leaves
// (FR-30, System Design §4.5): the stored proposal is the caller's input again, days later, so it
// is parsed with the command's own request schema and judged with the command's own rules on the
// card as the revert leaves it and by the people as they stand now. A proposal that no longer
// passes is 409 RESOLUTION_NOT_APPLICABLE on `body.outcomes`, never a 500 and never skipped. The
// resolution change carries no text, so a proposal's summary or reason stays on its objection.
//
//   const plan = await planProposal(tx, context, state, steps, { proposerUserId, proposal });

/** A stored proposal and the person who made it. */
export interface ProposalInput {
  readonly proposerUserId: string;
  /** `proposed_command` as stored: `{ command, ...fields }`, not yet trusted. */
  readonly proposal: unknown;
}

const TRANSITION_COMMANDS = Object.keys(TRANSITIONS);

/**
 * The proposals a decision can run: a status step, a cancellation, a field edit, an assignment,
 * the author's edit or deletion of a comment and the removal of a file. A deletion request and the
 * finalization of an upload are not here: nothing in the design says how a resolution, which has
 * no dispute window, would create the request or name the file's uploader (FR-22, FR-30).
 */
const RUNNABLE: ReadonlySet<string> = new Set([
  ...TRANSITION_COMMANDS,
  'card.cancel',
  'card.edit-metadata',
  'card.replace-assignment',
  'comment.edit',
  'comment.delete',
  'attachment.remove',
]);

/** Whether the stored proposal names a command that a decision can run. */
export function isRunnable(proposal: unknown): boolean {
  return commandOf(proposal) !== null;
}

/** Whether the stored proposal is the edit or the deletion of a comment. */
export function isCommentProposal(proposal: unknown): boolean {
  const command = commandOf(proposal);
  return command === 'comment.edit' || command === 'comment.delete';
}

function commandOf(proposal: unknown): string | null {
  if (typeof proposal !== 'object' || proposal === null) return null;
  const { command } = proposal as { command?: unknown };
  return typeof command === 'string' && RUNNABLE.has(command) ? command : null;
}

const notApplicable = (): ApiException =>
  new ApiException('RESOLUTION_NOT_APPLICABLE', 'body.outcomes');

type Parsed =
  | { readonly kind: 'TRANSITION'; readonly command: TransitionCommand }
  | { readonly kind: 'CANCEL' }
  | { readonly kind: 'METADATA'; readonly body: CardMetadataEditRequest }
  | { readonly kind: 'ASSIGNMENT'; readonly body: CardReplaceAssignmentRequest }
  | { readonly kind: 'COMMENT_EDIT'; readonly text: string }
  | { readonly kind: 'COMMENT_DELETE' }
  | { readonly kind: 'FILE_REMOVE'; readonly attachmentId: string };

/**
 * What the challenged change names, for the proposals that depend on it: the status it started
 * from (a status step is judged against it) and the comment it changed (a comment proposal
 * stores no comment ID, its target is the comment of the challenged change).
 */
export interface ProposalSubject {
  readonly origin: CardStatus | null;
  readonly commentId: string | null;
}

/**
 * The stored proposal read through the command's request schema, with the operation ID and the
 * context that the row keeps in its own columns put back as placeholders. Null when it does not
 * pass: a field the schema does not know, a blank summary or reason, a wrong type.
 */
function parse(proposal: unknown): Parsed | null {
  const command = commandOf(proposal);
  if (command === null) return null;
  const body = {
    ...Object.fromEntries(
      Object.entries(proposal as object).filter(
        ([key]) =>
          key !== 'command' && !(command === 'attachment.remove' && key === 'attachmentId'),
      ),
    ),
    operationId: uuidv7(),
    contextRef: 'stored',
  };
  switch (command) {
    case 'card.start':
    case 'card.begin-review':
    case 'card.approve':
      return cardTransitionRequestSchema.safeParse(body).success
        ? { kind: 'TRANSITION', command }
        : null;
    case 'card.submit':
    case 'card.complete':
      return cardSubmissionRequestSchema.safeParse(body).success
        ? { kind: 'TRANSITION', command }
        : null;
    case 'card.request-revision':
      return cardRevisionRequestSchema.safeParse(body).success
        ? { kind: 'TRANSITION', command }
        : null;
    case 'card.cancel':
      return cardCancelRequestSchema.safeParse(body).success ? { kind: 'CANCEL' } : null;
    case 'card.edit-metadata': {
      const result = cardMetadataEditRequestSchema.safeParse(body);
      return result.success ? { kind: 'METADATA', body: result.data } : null;
    }
    case 'comment.edit': {
      const result = editCommentRequestSchema.safeParse(body);
      return result.success
        ? { kind: 'COMMENT_EDIT', text: result.data.body.toWellFormed() }
        : null;
    }
    case 'comment.delete':
      return deleteCommentRequestSchema.safeParse(body).success ? { kind: 'COMMENT_DELETE' } : null;
    case 'attachment.remove': {
      const attachmentId = z
        .uuid()
        .safeParse((proposal as { attachmentId?: unknown }).attachmentId);
      return attachmentId.success && removeAttachmentRequestSchema.safeParse(body).success
        ? { kind: 'FILE_REMOVE', attachmentId: attachmentId.data }
        : null;
    }
    default: {
      const result = cardReplaceAssignmentRequestSchema.safeParse(body);
      return result.success ? { kind: 'ASSIGNMENT', body: result.data } : null;
    }
  }
}

/**
 * The elements the stored proposal writes, from its own text and without the card: null when it
 * does not parse (it is then refused when it is planned). The write sets are those the command's
 * conflict detection uses (System Design §4.8.2).
 */
export function proposalWrites(proposal: unknown, commentId: string | null): WriteElement[] | null {
  const parsed = parse(proposal);
  if (parsed === null) return null;
  switch (parsed.kind) {
    case 'COMMENT_EDIT':
    case 'COMMENT_DELETE':
      return commentId === null ? null : [commentElement(commentId)];
    case 'FILE_REMOVE':
      return [attachmentElement(parsed.attachmentId)];
    case 'TRANSITION':
      return [...COMMAND_WRITE_SETS[parsed.command]];
    case 'CANCEL':
      return [...COMMAND_WRITE_SETS['card.cancel']];
    case 'METADATA':
      return sentFields(parsed.body).map(({ field }) => field);
    case 'ASSIGNMENT':
      return [parsed.body.role];
  }
}

/**
 * Plans the proposal on the card as the steps so far (`done`, the revert and the proposals before
 * this one) leave it, advancing `state`. 409 RESOLUTION_NOT_APPLICABLE when the stored proposal
 * does not parse, its author is no longer an effective member with the authority the command
 * needs, the card holds an invalid assignment (FR-20), or the command's own rule refuses the card
 * it would run on: the step's origin status and review mode, the status that locks the fields,
 * nothing that would change, a role that is not on hold, or a new holder who is not valid. A step
 * is judged against the subject's `origin` when the revert leaves a different status than the
 * challenged change started from (an overturned approval), and against the card as it stands
 * otherwise. A comment proposal runs on the comment as it stands, with no revert (a comment change
 * has none): the author must still be a participant and the comment not deleted, and an edit must
 * change the text. A file removal needs the person who may remove it (an owner, or the uploader who
 * still holds an assignment), a card that takes files after the revert, and an active file.
 */
export async function planProposal(
  db: PolicyDb,
  context: PlanContext,
  state: PlanState,
  done: readonly RevertStep[],
  { proposerUserId, proposal }: ProposalInput,
  subject: ProposalSubject,
): Promise<ProposalPlan> {
  const parsed = parse(proposal);
  if (parsed === null) throw notApplicable();
  const members = await effectiveMembers(db, context.workspaceId);
  const proposer = members.get(proposerUserId);
  if (proposer === undefined) throw notApplicable();
  const card = {
    status: state.status,
    assigneeUserId: state.assigneeUserId,
    reviewerUserId: state.reviewerUserId,
  };
  const held = heldRolesOf(members, context.reviewRequired, card);

  switch (parsed.kind) {
    case 'TRANSITION': {
      const step = TRANSITIONS[parsed.command];
      const holder = step.role === 'ASSIGNEE' ? card.assigneeUserId : card.reviewerUserId;
      if (
        holder !== proposerUserId ||
        held.length > 0 ||
        (subject.origin ?? card.status) !== step.from ||
        (step.reviewRequired !== 'either' && step.reviewRequired !== context.reviewRequired)
      ) {
        throw notApplicable();
      }
      state.status = step.to;
      return status(step.to, step.changeType === 'REVISION_REQUESTED', [
        ...COMMAND_WRITE_SETS[parsed.command],
      ]);
    }
    case 'CANCEL':
      if (proposer.role !== 'OWNER' || FINISHED.includes(card.status)) throw notApplicable();
      state.status = 'CANCELLED';
      return status('CANCELLED', false, [...COMMAND_WRITE_SETS['card.cancel']]);
    case 'METADATA': {
      if (proposer.role !== 'OWNER' || held.length > 0 || !EDITABLE.includes(card.status)) {
        throw notApplicable();
      }
      const values = metadataValues(await metadataOf(db, context.cardId));
      for (const step of done) {
        if (step.kind !== 'METADATA') continue;
        for (const { field, value } of step.fields) {
          if (field in values) values[field as keyof typeof values] = value;
        }
      }
      const sent = sentFields(parsed.body);
      const fields = sent
        .filter(({ field, after }) => values[field] !== after)
        .map(({ field, after }) => ({ field, value: after }));
      if (fields.length === 0) throw notApplicable();
      return {
        steps: [{ kind: 'METADATA', fields }],
        effects: fields.map(({ field }) => ({ element: field, to: null })),
        writes: sent.map(({ field }) => field),
      };
    }
    case 'COMMENT_EDIT':
    case 'COMMENT_DELETE': {
      const comment = await commentOf(db, context.cardId, subject.commentId);
      const participant =
        proposer.role === 'OWNER' ||
        card.assigneeUserId === proposerUserId ||
        card.reviewerUserId === proposerUserId;
      if (comment === undefined) throw notApplicable();
      if (comment.deletedAt !== null || comment.authorUserId !== proposerUserId || !participant) {
        throw notApplicable();
      }
      const element = commentElement(comment.id);
      if (parsed.kind === 'COMMENT_DELETE') {
        return {
          steps: [{ kind: 'COMMENT_DELETE', commentId: comment.id }],
          effects: [{ element, to: 'DELETED' }],
          writes: [element],
        };
      }
      if (comment.body === parsed.text) throw notApplicable();
      return {
        steps: [{ kind: 'COMMENT_EDIT', commentId: comment.id, body: parsed.text }],
        effects: [{ element, to: null }],
        writes: [element],
      };
    }
    case 'FILE_REMOVE': {
      const file = await fileOf(db, context.cardId, parsed.attachmentId);
      const after = done.findLast(
        (step) => step.kind === 'FILE' && step.attachmentId === parsed.attachmentId,
      );
      const present = after?.kind === 'FILE' ? after.to : file?.state;
      const participant =
        proposer.role === 'OWNER' ||
        card.assigneeUserId === proposerUserId ||
        card.reviewerUserId === proposerUserId;
      if (
        file === undefined ||
        present !== 'ACTIVE' ||
        !participant ||
        (proposer.role !== 'OWNER' && file.uploaderUserId !== proposerUserId) ||
        held.length > 0 ||
        !takesFiles(card.status)
      ) {
        throw notApplicable();
      }
      state.activeFiles -= 1;
      const element = attachmentElement(parsed.attachmentId);
      return {
        steps: [{ kind: 'FILE', attachmentId: parsed.attachmentId, to: 'REMOVED' }],
        effects: [{ element, to: 'REMOVED' }],
        writes: [element],
      };
    }
    case 'ASSIGNMENT': {
      const { role, newUserId } = parsed.body;
      if (proposer.role !== 'OWNER' || !held.includes(role)) throw notApplicable();
      const next =
        role === 'ASSIGNEE'
          ? { ...card, assigneeUserId: newUserId }
          : { ...card, reviewerUserId: newUserId };
      if (invalidRoles(members, context.reviewRequired, next).includes(role)) {
        throw notApplicable();
      }
      return replacement(state, role, newUserId);
    }
  }
}

async function commentOf(
  db: PolicyDb,
  cardId: string,
  commentId: string | null,
): Promise<{ id: string; authorUserId: string; deletedAt: Date | null; body: string } | undefined> {
  if (commentId === null) return undefined;
  const [row] = await db.$queryRaw<
    { id: string; authorUserId: string; deletedAt: Date | null; body: string }[]
  >`
    SELECT c.id, c.author_user_id AS "authorUserId", c.deleted_at AS "deletedAt", v.body
      FROM comments c
      JOIN comment_versions v ON v.comment_id = c.id AND v.version_no = c.current_version_no
     WHERE c.id = ${commentId}::uuid AND c.card_id = ${cardId}::uuid`;
  return row;
}

async function fileOf(
  db: PolicyDb,
  cardId: string,
  attachmentId: string,
): Promise<{ state: string; uploaderUserId: string } | undefined> {
  const [row] = await db.$queryRaw<{ state: string; uploaderUserId: string }[]>`
    SELECT a.state::text AS state, ch.actor_user_id AS "uploaderUserId"
      FROM attachments a JOIN card_changes ch ON ch.id = a.added_change_id
     WHERE a.id = ${attachmentId}::uuid AND a.card_id = ${cardId}::uuid`;
  return row;
}

function status(
  to: 'TO_DO' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'IN_REVIEW' | 'DONE' | 'CANCELLED',
  revisionRequested: boolean,
  writes: WriteElement[],
): ProposalPlan {
  const settles = to === 'DONE' || to === 'CANCELLED' ? to : null;
  return {
    steps: [{ kind: 'STATUS', to, revisionRequested, settles }],
    effects: [
      { element: 'STATUS', to },
      ...(revisionRequested ? [{ element: 'REVISION_REQUESTED', to: 'true' }] : []),
    ],
    writes,
  };
}

function replacement(state: PlanState, role: AssignmentRole, userId: string): ProposalPlan {
  if (role === 'ASSIGNEE') state.assigneeUserId = userId;
  else state.reviewerUserId = userId;
  return {
    steps: [{ kind: 'ASSIGNMENT', role, userId }],
    effects: [{ element: role, to: userId }],
    writes: [role],
  };
}
