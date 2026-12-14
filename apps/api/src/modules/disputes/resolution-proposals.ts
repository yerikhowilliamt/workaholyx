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
} from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { EDITABLE, metadataOf, metadataValues, sentFields } from '../cards/card-metadata.service';
import { effectiveMembers, FINISHED, heldRolesOf, invalidRoles } from '../cards/card-policy';
import { COMMAND_WRITE_SETS, type WriteElement } from '../cards/card-staleness';
import { TRANSITIONS, type TransitionCommand } from '../cards/card-workflow.service';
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

/** The proposals a decision can run: a status step, a cancellation, a field edit, an assignment. */
const RUNNABLE: ReadonlySet<string> = new Set([
  ...TRANSITION_COMMANDS,
  'card.cancel',
  'card.edit-metadata',
  'card.replace-assignment',
]);

/** Whether the stored proposal names a command that a decision can run. */
export function isRunnable(proposal: unknown): boolean {
  return commandOf(proposal) !== null;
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
  | { readonly kind: 'ASSIGNMENT'; readonly body: CardReplaceAssignmentRequest };

/**
 * The stored proposal read through the command's request schema, with the operation ID and the
 * context that the row keeps in its own columns put back as placeholders. Null when it does not
 * pass: a field the schema does not know, a blank summary or reason, a wrong type.
 */
function parse(proposal: unknown): Parsed | null {
  const command = commandOf(proposal);
  if (command === null) return null;
  const body = {
    ...Object.fromEntries(Object.entries(proposal as object).filter(([key]) => key !== 'command')),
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
export function proposalWrites(proposal: unknown): WriteElement[] | null {
  const parsed = parse(proposal);
  if (parsed === null) return null;
  switch (parsed.kind) {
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
 * is judged against `origin` when the revert leaves a different status than the challenged change
 * started from (an overturned approval), and against the card as it stands otherwise.
 */
export async function planProposal(
  db: PolicyDb,
  context: PlanContext,
  state: PlanState,
  done: readonly RevertStep[],
  { proposerUserId, proposal }: ProposalInput,
  origin: CardStatus | null = null,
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
        (origin ?? card.status) !== step.from ||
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
