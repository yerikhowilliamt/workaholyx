import type { ObjectionOutcome, ResolutionImpact } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';

// What a decision may do with each objection of a case and what it would change (System Design
// §4.5, FR-30). Pure: the preview and the confirmation call the same functions over the same rows,
// so the impact the handler saw is the impact the confirmation recomputes and compares.

/** An objection of the case, in registration order, as the impact needs it. */
export interface CaseObjectionRef {
  readonly id: string;
  readonly kind: 'CONFLICT_PROPOSAL' | 'MANUAL_OBJECTION';
  readonly targetChangeId: string;
}

/**
 * The outcomes the design offers for an objection (ERD §2.5): the saved result can always stand, a
 * competing proposal can be selected only for a conflict proposal, and a correction can be granted
 * only for a manual objection.
 */
export function allowedOutcomes(kind: CaseObjectionRef['kind']): ObjectionOutcome[] {
  return kind === 'CONFLICT_PROPOSAL'
    ? ['PRESERVE_SAVED', 'SELECT_PROPOSAL']
    : ['PRESERVE_SAVED', 'GRANT_CORRECTION'];
}

/** Whether a decision can apply the outcome today; only preserving writes nothing to the card. */
const isApplicable = (outcome: ObjectionOutcome): boolean => outcome === 'PRESERVE_SAVED';

/**
 * The chosen outcomes by objection. 400 VALIDATION_ERROR on `body.outcomes` when one names an
 * objection that is not in the case or repeats one; with `complete`, also when an objection of the
 * case has none (a decision addresses every objection). 409 RESOLUTION_NOT_APPLICABLE on the same
 * field for an outcome that the objection's kind does not offer or that cannot be applied yet. A
 * stored refusal names a field, never an index or an ID (the receipt holds no input).
 */
export function chosenOutcomes(
  objections: readonly CaseObjectionRef[],
  chosen: readonly { readonly objectionId: string; readonly outcome: ObjectionOutcome }[],
  complete: boolean,
): Map<string, ObjectionOutcome> {
  const byId = new Map(objections.map((objection) => [objection.id, objection]));
  const outcomes = new Map<string, ObjectionOutcome>();
  for (const { objectionId, outcome } of chosen) {
    if (!byId.has(objectionId) || outcomes.has(objectionId)) {
      throw new ApiException('VALIDATION_ERROR', 'body.outcomes');
    }
    outcomes.set(objectionId, outcome);
  }
  if (complete && outcomes.size !== objections.length) {
    throw new ApiException('VALIDATION_ERROR', 'body.outcomes');
  }
  for (const [objectionId, outcome] of outcomes) {
    const kind = byId.get(objectionId)?.kind;
    if (kind === undefined || !allowedOutcomes(kind).includes(outcome) || !isApplicable(outcome)) {
      throw new ApiException('RESOLUTION_NOT_APPLICABLE', 'body.outcomes');
    }
  }
  return outcomes;
}

/** The impact of the chosen outcomes, in the order of `objections`, so two runs compare equal. */
export function impactOf(
  objections: readonly CaseObjectionRef[],
  outcomes: ReadonlyMap<string, ObjectionOutcome>,
): ResolutionImpact {
  return {
    outcomes: objections.flatMap(({ id, targetChangeId }) => {
      const outcome = outcomes.get(id);
      return outcome === undefined
        ? []
        : [{ objectionId: id, outcome, targetChangeId, resultingChange: null, supersedes: [] }];
    }),
  };
}
