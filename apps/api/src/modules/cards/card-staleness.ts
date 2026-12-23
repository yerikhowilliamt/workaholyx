// Conflict classification (System Design §4.8.2, ADR-0003). A command names the card version it
// was based on and carries the observed context it was read in. At that version it runs normally
// (step 2). Behind it, the changes recorded after the context's last change sequence are read;
// when none of them wrote an element the command writes, the command runs on the current state
// (step 3). An overlap with a change that can still be disputed is a conflict (step 4: the caller
// records it, `classifyStale` throws ConflictFound); an overlap with a settled change answers
// STALE_FINAL and with one that cannot be disputed STALE_REFRESH (step 5). A command whose
// expected version is above the card's answers STALE_REFRESH.
//
// A comment edit or delete is classified the same way over the changes of that one comment (System
// Design §4.8.2 "Write sets"): its write set is the comment itself, and a delete leaves the comment's
// version as it was, so it reads the changes after the token's sequence whatever the version says.
//
// The later changes are read by `sequence`, the order of the card's changes; a comment change does
// not advance the card version and writes no element of the card write set, only its own comment.
import type { AssignmentRole, CardStatus } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import { Prisma } from '../../generated/prisma/client';
import type { PolicyDb } from '../organizations/access';
import type { VerifiedContext } from './context-ref';

export const METADATA = ['TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY'] as const;

/**
 * An element of the card write set: status, a metadata field, an assignment, or one attachment
 * by its ID (System Design §4.8.2 "each attachment ID"); and one comment, which only a change of
 * that comment writes. `ATTACHMENT` alone stands for every attachment: what a change of unknown
 * type wrote.
 */
export type WriteElement =
  | 'STATUS'
  | (typeof METADATA)[number]
  | AssignmentRole
  | 'ATTACHMENT'
  | `ATTACHMENT:${string}`
  | `COMMENT:${string}`;

/** The write-set element of one attachment. */
export const attachmentElement = (attachmentId: string): WriteElement =>
  `ATTACHMENT:${attachmentId}`;

/** The write-set element of one comment: two comments of a card never conflict. */
export const commentElement = (commentId: string): WriteElement => `COMMENT:${commentId}`;

const EVERY_ELEMENT: readonly WriteElement[] = [
  'STATUS',
  ...METADATA,
  'ASSIGNEE',
  'REVIEWER',
  'ATTACHMENT',
];

/** A change recorded after the command's base version, with its field and assignment rows. */
export interface LaterChange {
  readonly id: string;
  /** The person whose command it was: the one a conflict warns. */
  readonly actorUserId: string;
  readonly finality: string;
  /**
   * Whether a dispute against it is still timely at the read's `registeredAt` (System Design
   * §4.4): the anchor is not verified yet (it counts as open, §4.8.1), or the registration time is
   * before `dispute_closes_at`. Decided by the database, at its microsecond.
   */
  readonly windowOpen: boolean;
  readonly changeType: string;
  /** The card's status before the change, for a change that moved it; else null. */
  readonly fromStatus: CardStatus | null;
  readonly fields: readonly string[];
  /** The value each field held before the change, for a metadata edit; else empty. */
  readonly fieldValues: readonly { readonly field: string; readonly before: string | null }[];
  readonly roles: readonly string[];
  /** The holder each assignment row replaced, for a replacement; else empty. */
  readonly replaced: readonly { readonly role: AssignmentRole; readonly previousUserId: string }[];
  /** The file an attachment change added or removed; else null. */
  readonly attachmentId: string | null;
  /** The comment a comment change edited or deleted; else null. */
  readonly commentId: string | null;
  /**
   * For a resolution, the elements of the effects of the outcomes that made it, as the decision
   * confirmed them (the resolution names no field, role or file of its own); empty for any other
   * change, and for a resolution no outcome names.
   */
  readonly resolutionWrites: readonly string[];
}

/**
 * The elements a recorded change wrote. Every workflow transition, cancellation and deletion
 * request writes the status; a metadata edit writes the fields of its rows; a replacement the
 * roles of its rows; an attachment change the file it added or removed; a comment change its
 * comment. A resolution writes the elements its decision named, so a command that writes others
 * is not stale because of it (step 3, V-03); a resolution no outcome names, and any type not
 * listed, counts as writing every element, so an unknown change can only refuse, never let a
 * command through.
 */
export function writeSetOf(change: LaterChange): readonly WriteElement[] {
  switch (change.changeType) {
    case 'STARTED':
    case 'SUBMITTED':
    case 'COMPLETED':
    case 'REVIEW_STARTED':
    case 'REVISION_REQUESTED':
    case 'APPROVED':
    case 'CANCELLED':
    case 'DELETION_REQUESTED':
      return ['STATUS'];
    case 'METADATA_EDITED':
      return METADATA.filter((field) => change.fields.includes(field));
    case 'ASSIGNMENT_REPLACED':
      return (['ASSIGNEE', 'REVIEWER'] as const).filter((role) => change.roles.includes(role));
    case 'ATTACHMENT_ADDED':
    case 'ATTACHMENT_REMOVED':
      return [change.attachmentId === null ? 'ATTACHMENT' : attachmentElement(change.attachmentId)];
    case 'COMMENT_EDITED':
    case 'COMMENT_DELETED':
      return change.commentId === null ? [] : [commentElement(change.commentId)];
    case 'RESOLUTION_APPLIED':
      return resolutionWriteSet(change.resolutionWrites);
    default:
      return EVERY_ELEMENT;
  }
}

/**
 * The write set of a resolution from the elements of its outcomes' effects. The revision indicator
 * is part of the status, and rejecting a request for deletion writes what the request wrote, the
 * status. An element it does not know widens the set to every element.
 */
function resolutionWriteSet(effects: readonly string[]): readonly WriteElement[] {
  if (effects.length === 0) return EVERY_ELEMENT;
  const written = new Set<WriteElement>();
  for (const element of effects) {
    if (element === 'DELETION_REQUEST' || element === 'REVISION_REQUESTED') written.add('STATUS');
    else if (isWriteElement(element)) written.add(element);
    else return EVERY_ELEMENT;
  }
  return [...written];
}

function isWriteElement(element: string): element is WriteElement {
  return (
    EVERY_ELEMENT.includes(element as WriteElement) ||
    element.startsWith('ATTACHMENT:') ||
    element.startsWith('COMMENT:')
  );
}

/**
 * The elements each command writes. A submission and a completion also lock the metadata fields
 * (System Design §4.8.2: "assignee submit versus owner title edit from the same base is step 4,
 * because the submission locks metadata"): their summary is about the fields the owner set. A
 * cancellation writes the status only: whether a card may be cancelled does not depend on its
 * fields, so an edit made since does not refresh it, while a cancellation made since refreshes an
 * edit through the field lock. The metadata edit writes the fields its body names and a
 * replacement the role it names, so theirs are not listed here.
 */
export const COMMAND_WRITE_SETS = {
  'card.start': ['STATUS'],
  'card.submit': ['STATUS', ...METADATA],
  'card.complete': ['STATUS', ...METADATA],
  'card.begin-review': ['STATUS'],
  'card.request-revision': ['STATUS'],
  'card.approve': ['STATUS'],
  'card.cancel': ['STATUS'],
} as const satisfies Record<string, readonly WriteElement[]>;

/**
 * Step 4 applies: the command conflicts with `target`, a change that can still be disputed, at
 * `registeredAt` (the database's `clock_timestamp()` as text, sampled once after the locks). The
 * caller records the command as an objection of the card's case (`registerConflict`).
 */
export class ConflictFound extends Error {
  override readonly name = 'ConflictFound';
  constructor(
    readonly target: LaterChange,
    readonly registeredAt: string,
  ) {
    super('The command conflicts with a change that can still be disputed.');
  }
}

/** The finalities of a change that may still be challenged. */
const DISPUTABLE: readonly string[] = ['OPEN', 'UNDER_CASE'];

/**
 * The SQL half of the timeliness rule, over a change aliased `ch`: true while its anchor is not
 * verified (it counts as open, System Design §4.8.1) or `registeredAt` is before
 * `dispute_closes_at`; a registration at the instant is late. Read as `windowOpen`.
 */
export const windowOpenAt = (registeredAt: string): Prisma.Sql =>
  Prisma.sql`COALESCE(NOT ch.anchor_verified OR ${registeredAt}::timestamptz < ch.dispute_closes_at,
                      false)`;

/**
 * Whether an objection against the change is timely (FR-35, FR-36, AC-37: one deadline per change,
 * the same for a conflict and a manual dispute): its finality is OPEN or UNDER_CASE and its window
 * was open at the registration time (`windowOpenAt`). Which change types may be challenged at all
 * is each caller's own rule.
 */
export const isTimely = (change: {
  readonly finality: string;
  readonly windowOpen: boolean;
}): boolean => DISPUTABLE.includes(change.finality) && change.windowOpen;

/**
 * Steps 4 and 5 over `candidates`, the changes the command conflicts with, oldest first: the
 * earliest that is disputable (not a resolution, and timely at `registeredAt`) is the target
 * (ConflictFound). With none, the earliest candidate decides: a resolution cannot be disputed
 * (STALE_REFRESH), any other is settled (STALE_FINAL).
 */
export function settleConflict(candidates: readonly LaterChange[], registeredAt: string): never {
  const target = candidates.find(
    (change) => change.changeType !== 'RESOLUTION_APPLIED' && isTimely(change),
  );
  if (target !== undefined) throw new ConflictFound(target, registeredAt);
  const first = candidates[0];
  throw new ApiException(
    first === undefined || first.changeType === 'RESOLUTION_APPLIED'
      ? 'STALE_REFRESH'
      : 'STALE_FINAL',
  );
}

/**
 * The change a command that was valid at its base is invalid now only because of (System Design
 * §4.8.2 step 4): replays `later` from the state at the base, as `before` undoes each change from
 * the current state, and returns the change that made the command invalid and left it invalid
 * until now, the last such step of the replay; `valid` judges the command on a state. Undefined
 * when the command is valid now or was never valid. `S` is the part of the card the rule reads
 * (its status, or its status and holders).
 */
export function invalidatingChange<S>(
  later: readonly LaterChange[],
  current: S,
  before: (after: S, change: LaterChange) => S,
  valid: (state: S) => boolean,
): LaterChange | undefined {
  const states: S[] = [current];
  for (const change of [...later].reverse()) {
    states.unshift(before(states[0] as S, change));
  }
  let culprit: LaterChange | undefined;
  later.forEach((change, index) => {
    const wasValid = valid(states[index] as S);
    const isValid = valid(states[index + 1] as S);
    if (wasValid && !isValid) culprit = change;
    else if (isValid) culprit = undefined;
  });
  return culprit;
}

/** The card's status before `change` given its status after it: a change that moved it names it. */
export const statusBefore = (after: CardStatus, change: LaterChange): CardStatus =>
  change.fromStatus ?? after;

/** The changes that wrote an element the command writes, oldest first. */
export function overlappingChanges(
  later: readonly LaterChange[],
  writes: readonly WriteElement[],
): LaterChange[] {
  return later.filter((change) =>
    writeSetOf(change).some((element) => writes.some((written) => overlaps(element, written))),
  );
}

/** Two elements overlap when equal, or when one is every attachment and the other one of them. */
function overlaps(a: WriteElement, b: WriteElement): boolean {
  const anyFile = (all: WriteElement, one: WriteElement) =>
    all === 'ATTACHMENT' && one.startsWith('ATTACHMENT:');
  return a === b || anyFile(a, b) || anyFile(b, a);
}

/**
 * The card's status at the command's base version: the status the first later change that moved
 * the card moved it from, or the current one when none did. A rule that depends on the status
 * uses it to tell a command that was valid at its base and is invalid now (a conflict, step 4)
 * from one that was invalid already (its own refusal).
 */
export function statusAtBase(current: CardStatus, later: readonly LaterChange[]): CardStatus {
  return later.find((change) => change.fromStatus !== null)?.fromStatus ?? current;
}

/**
 * The card's assignments at the command's base version: for each role, the holder the first later
 * replacement of it replaced, or the current one when none did. A replacement uses it, as a status
 * rule uses statusAtBase, to tell a command valid at its base and invalid now from one that was
 * invalid already.
 */
export function assignmentsAtBase<
  T extends { assigneeUserId: string; reviewerUserId: string | null },
>(current: T, later: readonly LaterChange[]): T {
  const first = (role: AssignmentRole) =>
    later.flatMap((change) => change.replaced).find((row) => row.role === role)?.previousUserId;
  return {
    ...current,
    assigneeUserId: first('ASSIGNEE') ?? current.assigneeUserId,
    reviewerUserId: first('REVIEWER') ?? current.reviewerUserId,
  };
}

/**
 * The value of each metadata field at the command's base version: what the first later edit of
 * it replaced, or the current value when none touched it. A metadata edit uses it to tell a
 * command that changed nothing at its base and changes nothing now (its own refusal) from one
 * that merely lands on a value other edits passed through.
 */
export function fieldsAtBase(
  current: Readonly<Record<string, string | null>>,
  later: readonly LaterChange[],
): Record<string, string | null> {
  const atBase: Record<string, string | null> = { ...current };
  for (const field of Object.keys(current)) {
    const first = later.flatMap((change) => change.fieldValues).find((row) => row.field === field);
    if (first !== undefined) atBase[field] = first.before;
  }
  return atBase;
}

/**
 * The card's changes that match `where` (a condition on `ch`), oldest first, with their field,
 * assignment and file rows. `registeredAt` judges each change's window (`windowOpen`).
 */
export async function readChanges(
  db: PolicyDb,
  where: Prisma.Sql,
  registeredAt: string,
): Promise<LaterChange[]> {
  return db.$queryRaw<LaterChange[]>`
    SELECT ch.id, ch.actor_user_id AS "actorUserId", ch.finality::text AS finality,
           ${windowOpenAt(registeredAt)} AS "windowOpen",
           ch.change_type::text AS "changeType", ch.from_status::text AS "fromStatus",
           ARRAY(SELECT f.field::text FROM card_field_changes f
                  WHERE f.change_id = ch.id) AS fields,
           COALESCE((SELECT jsonb_agg(jsonb_build_object(
                              'field', f.field, 'before', f.before_value))
                       FROM card_field_changes f WHERE f.change_id = ch.id),
                    '[]'::jsonb) AS "fieldValues",
           ARRAY(SELECT a.role::text FROM card_assignment_changes a
                  WHERE a.change_id = ch.id) AS roles,
           COALESCE((SELECT jsonb_agg(jsonb_build_object(
                              'role', a.role, 'previousUserId', a.previous_user_id))
                       FROM card_assignment_changes a
                      WHERE a.change_id = ch.id AND a.previous_user_id IS NOT NULL),
                    '[]'::jsonb) AS "replaced",
           ch.attachment_id AS "attachmentId",
           ch.comment_id AS "commentId",
           ARRAY(SELECT DISTINCT effect ->> 'element'
                   FROM dispute_objection_outcomes o
                   JOIN dispute_decisions d ON d.id = o.decision_id,
                        jsonb_array_elements(d.confirmed_impact -> 'outcomes') AS item,
                        jsonb_array_elements(item -> 'resultingChange' -> 'effects') AS effect
                  WHERE o.resulting_change_id = ch.id
                    AND item ->> 'objectionId' = o.objection_id::text) AS "resolutionWrites"
      FROM card_changes ch
     WHERE ${where}
     ORDER BY ch.sequence`;
}

/** The changes recorded after the context's last change sequence, oldest first. */
async function laterChanges(
  db: PolicyDb,
  cardId: string,
  context: VerifiedContext,
  registeredAt: string,
  commentId: string | null,
): Promise<LaterChange[]> {
  return readChanges(
    db,
    Prisma.sql`ch.card_id = ${cardId}::uuid
       AND ch.sequence > ${context.lastChangeSequence}
       AND (${commentId}::uuid IS NULL OR ch.comment_id = ${commentId}::uuid)`,
    registeredAt,
  );
}

/** The database clock as text, at full precision: what the objection stores as `registered_at`. */
async function registrationTime(db: PolicyDb): Promise<string> {
  const [row] = await db.$queryRaw<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
  if (row === undefined) throw new Error('clock_timestamp() returned no row.');
  return row.at;
}

/** What `classifyStale` answers when the command runs. */
export interface Classified {
  /**
   * What `judge.refusedAtBase` answered: the refusal the command deserves now and deserved at its
   * base too, so it is not a conflict (System Design §4.8.2 step 1, FR-29) whatever it overlaps.
   * Null when it answered none or nothing was read.
   */
  readonly refusalAtBase: ApiException | null;
}

/** What a command says about itself to `classifyStale`, judged on the changes read under the lock. */
export interface StaleJudgement {
  /**
   * The refusal the command deserves on the card now and deserved on the card as it was at its
   * base, or null. It is its own refusal, never a conflict, whatever it overlaps; the caller
   * throws it after the admission check.
   */
  readonly refusedAtBase?: (later: readonly LaterChange[]) => ApiException | null;
  /**
   * The change that made a command valid at its base invalid now (`invalidatingChange`), or
   * undefined when it is valid now. The conflict is against that change even when an earlier
   * one overlaps the command (System Design §4.8.2 step 4: the change `s` the command conflicts
   * with is the one that made it invalid); a command valid now conflicts with the earliest
   * overlapping change.
   */
  readonly invalidatedBy?: (later: readonly LaterChange[]) => LaterChange | undefined;
  /**
   * The comment of a comment edit or delete: S is limited to that comment's changes (System
   * Design §4.8.2 "Write sets") and is read even when the version number matches, because a
   * delete leaves the comment's version as it was.
   */
  readonly onlyComment?: string;
}

/**
 * Steps 2 to 5 for the command based on the version of its verified `context` (the card's version,
 * or for a comment command with `judge.onlyComment` the comment's, in `currentVersion`), read under
 * the card's row lock. Returns when the command runs (or is refused on its own, see `Classified`).
 * Throws ConflictFound for a conflict with a change that can still be
 * disputed (step 4), STALE_FINAL or STALE_REFRESH for step 5, and STALE_REFRESH for a version
 * the card never had. `judge` is asked once the later changes are read.
 */
export async function classifyStale(
  db: PolicyDb,
  cardId: string,
  currentVersion: number,
  context: VerifiedContext,
  writes: readonly WriteElement[],
  judge: StaleJudgement = {},
): Promise<Classified> {
  const expectedVersion = context.version;
  const commentId = judge.onlyComment ?? null;
  if (expectedVersion === currentVersion && commentId === null) {
    return { refusalAtBase: null };
  }
  if (expectedVersion > currentVersion) throw new ApiException('STALE_REFRESH');
  const registeredAt = await registrationTime(db);
  const later = await laterChanges(db, cardId, context, registeredAt, commentId);
  const refusalAtBase = judge.refusedAtBase?.(later) ?? null;
  if (refusalAtBase === null) {
    const cause = judge.invalidatedBy?.(later);
    if (cause !== undefined) settleConflict([cause], registeredAt);
    const overlapping = overlappingChanges(later, writes);
    if (overlapping.length > 0) settleConflict(overlapping, registeredAt);
  }
  return { refusalAtBase };
}
