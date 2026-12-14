import type { ObjectionOutcome, ResolutionImpact } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import { Prisma } from '../../generated/prisma/client';
import { readChanges, writeSetOf } from '../cards/card-staleness';
import type { PolicyDb } from '../organizations/access';
import {
  isRevertible,
  type PlanContext,
  type PlanState,
  planRevert,
  type RevertPlan,
} from './resolution-effects';

// What a decision may do with each objection of a case and what it would change (System Design
// §4.5, FR-30). The preview and the confirmation call the same functions over the same rows, so
// the impact the handler saw is the impact the confirmation recomputes and compares.

/** An objection of the case, in registration order, as the impact needs it. */
export interface CaseObjectionRef {
  readonly id: string;
  readonly kind: 'CONFLICT_PROPOSAL' | 'MANUAL_OBJECTION';
  readonly targetChangeId: string;
  readonly targetType: string;
}

/**
 * The outcomes the design offers for an objection (ERD §2.5): the saved result can always stand, a
 * competing proposal can be selected only for a conflict proposal, and a correction can be granted
 * only for a manual objection against a change that can be reverted (P26: a created card can only
 * be preserved).
 */
export function allowedOutcomes(
  kind: CaseObjectionRef['kind'],
  targetType: string,
): ObjectionOutcome[] {
  if (kind === 'CONFLICT_PROPOSAL') return ['PRESERVE_SAVED', 'SELECT_PROPOSAL'];
  return isRevertible(targetType) ? ['PRESERVE_SAVED', 'GRANT_CORRECTION'] : ['PRESERVE_SAVED'];
}

/** Whether a decision can apply the outcome today. */
const isApplicable = (outcome: ObjectionOutcome): boolean =>
  outcome === 'PRESERVE_SAVED' || outcome === 'GRANT_CORRECTION';

/**
 * The chosen outcomes by objection. 400 VALIDATION_ERROR on `body.outcomes` when one names an
 * objection that is not in the case or repeats one; with `complete`, also when an objection of the
 * case has none (a decision addresses every objection). 409 RESOLUTION_NOT_APPLICABLE on the same
 * field for an outcome that the objection does not offer or that cannot be applied yet. A stored
 * refusal names a field, never an index or an ID (the receipt holds no input).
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
    const objection = byId.get(objectionId);
    if (
      objection === undefined ||
      !allowedOutcomes(objection.kind, objection.targetType).includes(outcome) ||
      !isApplicable(outcome)
    ) {
      throw new ApiException('RESOLUTION_NOT_APPLICABLE', 'body.outcomes');
    }
  }
  return outcomes;
}

/** The objections that challenge one change and what the decision does with it. */
export interface OutcomeGroup {
  readonly targetChangeId: string;
  readonly objectionIds: string[];
  /** Null when the saved change stands; else the revert that applies it. */
  readonly plan: RevertPlan | null;
}

/** The impact of the chosen outcomes, and the groups the confirmation applies, oldest first. */
export interface PlannedDecision {
  readonly impact: ResolutionImpact;
  /** The groups that change the card, in the order of their challenged changes' history. */
  readonly applying: OutcomeGroup[];
}

/**
 * Plans the chosen outcomes (a subset for a preview) over the card as it stands: the impact in the
 * order of `objections`, so two runs compare equal, and the reverts that a confirmation applies.
 * Objections that challenge one change form one group: they must agree (400 VALIDATION_ERROR on
 * `body.outcomes` when one preserves what another corrects), and a correction granted twice is
 * applied once. 400 as well when two groups would write one element, or when a group would replace
 * a change that another objection of the case challenges (P24: no two outcomes write one element
 * differently). Reads only; 409 RESOLUTION_NOT_APPLICABLE from `planRevert`.
 */
export async function planDecision(
  db: PolicyDb,
  context: PlanContext,
  objections: readonly CaseObjectionRef[],
  outcomes: ReadonlyMap<string, ObjectionOutcome>,
): Promise<PlannedDecision> {
  const groups = new Map<string, { objectionIds: string[]; outcomes: Set<ObjectionOutcome> }>();
  for (const objection of objections) {
    const outcome = outcomes.get(objection.id);
    if (outcome === undefined) continue;
    const group = groups.get(objection.targetChangeId) ?? {
      objectionIds: [],
      outcomes: new Set<ObjectionOutcome>(),
    };
    group.objectionIds.push(objection.id);
    group.outcomes.add(outcome);
    groups.set(objection.targetChangeId, group);
  }
  for (const group of groups.values()) {
    if (group.outcomes.size > 1) throw new ApiException('VALIDATION_ERROR', 'body.outcomes');
  }

  const state: PlanState = { activeFiles: await activeFilesOf(db, context.cardId) };
  const planned: OutcomeGroup[] = [];
  const applyingIds = [...groups]
    .filter(([, group]) => !group.outcomes.has('PRESERVE_SAVED'))
    .map(([targetChangeId]) => targetChangeId);
  // Oldest challenged change first, so the file cap is judged in the order the history was written.
  const plans = new Map<string, RevertPlan>();
  for (const targetChangeId of await inHistoryOrder(db, applyingIds)) {
    plans.set(targetChangeId, await planRevert(db, context, state, targetChangeId));
  }
  await requireNoClash(db, context.cardId, [...groups.keys()], plans);

  for (const [targetChangeId, group] of groups) {
    planned.push({
      targetChangeId,
      objectionIds: group.objectionIds,
      plan: plans.get(targetChangeId) ?? null,
    });
  }
  const planOf = new Map(planned.map((group) => [group.targetChangeId, group.plan]));
  return {
    impact: {
      outcomes: objections.flatMap(({ id, targetChangeId }) => {
        const outcome = outcomes.get(id);
        if (outcome === undefined) return [];
        const plan = planOf.get(targetChangeId) ?? null;
        return [
          {
            objectionId: id,
            outcome,
            targetChangeId,
            resultingChange:
              plan === null ? null : { changeType: 'RESOLUTION_APPLIED', effects: plan.effects },
            supersedes: plan?.supersedes ?? [],
          },
        ];
      }),
    },
    applying: planned
      .filter((group) => group.plan !== null)
      .sort((a, b) => ((a.plan?.sequence ?? 0n) < (b.plan?.sequence ?? 0n) ? -1 : 1)),
  };
}

/** The change IDs oldest first, by their place in the card's history. */
async function inHistoryOrder(db: PolicyDb, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes WHERE id = ANY(${[...ids]}::uuid[]) ORDER BY sequence`;
  return rows.map((row) => row.id);
}

async function activeFilesOf(db: PolicyDb, cardId: string): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::integer AS n FROM attachments
     WHERE card_id = ${cardId}::uuid AND state = 'ACTIVE'`;
  return row?.n ?? 0;
}

/**
 * 400 VALIDATION_ERROR on `body.outcomes` when a revert writes an element that another group of
 * the case also writes (its own revert, or the change it challenges), or replaces a change that
 * another group challenges: two outcomes would write one element differently (P24).
 */
async function requireNoClash(
  db: PolicyDb,
  cardId: string,
  targetIds: readonly string[],
  plans: ReadonlyMap<string, RevertPlan>,
): Promise<void> {
  if (plans.size === 0) return;
  const targets = await readChanges(
    db,
    Prisma.sql`ch.card_id = ${cardId}::uuid AND ch.id = ANY(${[...targetIds]}::uuid[])`,
    new Date().toISOString(),
  );
  for (const [id, plan] of plans) {
    for (const other of targets) {
      if (other.id === id) continue;
      const otherPlan = plans.get(other.id);
      // A card's creation is its first state: no correction undoes it, so keeping it clashes with nothing.
      const written = new Set<string>([
        ...(other.changeType === 'CREATED' ? [] : writeSetOf(other)),
        ...(otherPlan?.writes ?? []),
      ]);
      if (
        plan.supersedes.includes(other.id) ||
        plan.writes.some((element) => written.has(element))
      ) {
        throw new ApiException('VALIDATION_ERROR', 'body.outcomes');
      }
    }
  }
}
