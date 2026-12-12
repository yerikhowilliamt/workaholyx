// Conflict classification (System Design §4.8.2, ADR-0003). A command names the card version it
// was based on and carries the observed context it was read in. At that version it runs normally
// (step 2). Behind it, the changes recorded after the context's last change sequence are read;
// when none of them wrote an element the command writes, the command runs on the current state
// (step 3). An overlap with a change that can still be disputed is a conflict (step 4: the caller
// records it, `classifyStale` throws ConflictFound); an overlap with a settled change answers
// STALE_FINAL and with one that cannot be disputed STALE_REFRESH (step 5). A command whose
// expected version is above the card's answers STALE_REFRESH.
//
// `refuseStale` is the older form, for the discussion paths that do not record a conflict yet:
// any overlap is STALE_REFRESH.
//
// The later changes are read by `sequence`, the order of the card's changes; comment changes, which
// do not advance the card version, write no element of the card write set.
import type { AssignmentRole, CardStatus } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import type { PolicyDb } from '../organizations/access';
import type { VerifiedContext } from './context-ref';

export const METADATA = ['TITLE', 'DESCRIPTION', 'DUE_AT', 'PRIORITY'] as const;

/**
 * An element of the card write set: status, a metadata field, an assignment, or one attachment
 * by its ID (System Design §4.8.2 "each attachment ID"). `ATTACHMENT` alone stands for every
 * attachment: what a change of unknown type wrote.
 */
export type WriteElement =
  'STATUS' | (typeof METADATA)[number] | AssignmentRole | 'ATTACHMENT' | `ATTACHMENT:${string}`;

/** The write-set element of one attachment. */
export const attachmentElement = (attachmentId: string): WriteElement =>
  `ATTACHMENT:${attachmentId}`;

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
}

/**
 * The elements a recorded change wrote. Every workflow transition, cancellation and deletion
 * request writes the status; a metadata edit writes the fields of its rows; a replacement the
 * roles of its rows; an attachment change the file it added or removed; a comment change none. A resolution, and any type not listed, counts as
 * writing every element, so an unknown change can only refuse, never let a command through.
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
      return [];
    default:
      return EVERY_ELEMENT;
  }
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

/** The finalities of a change a conflicting command may still be recorded against. */
const DISPUTABLE: readonly string[] = ['OPEN', 'UNDER_CASE'];

/**
 * Steps 4 and 5 over `candidates`, the changes the command conflicts with, oldest first: the
 * earliest that is disputable (not a resolution, finality OPEN or UNDER_CASE, window open at
 * `registeredAt`) is the target (ConflictFound). With none, the earliest candidate decides: a
 * resolution cannot be disputed (STALE_REFRESH), any other is settled (STALE_FINAL).
 */
export function settleConflict(candidates: readonly LaterChange[], registeredAt: string): never {
  const target = candidates.find(
    (change) =>
      change.changeType !== 'RESOLUTION_APPLIED' &&
      DISPUTABLE.includes(change.finality) &&
      change.windowOpen,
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

/** Whether a command based on `expectedVersion` must refresh instead of running now. */
export function isStale(
  expectedVersion: number,
  currentVersion: number,
  later: readonly LaterChange[],
  writes: readonly WriteElement[],
): boolean {
  if (expectedVersion > currentVersion) return true;
  return later.some((change) =>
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

/** The changes recorded after the context's last change sequence, oldest first. */
async function laterChanges(
  db: PolicyDb,
  cardId: string,
  context: VerifiedContext,
  registeredAt: string,
): Promise<LaterChange[]> {
  return db.$queryRaw<LaterChange[]>`
    SELECT ch.id, ch.actor_user_id AS "actorUserId", ch.finality::text AS finality,
           COALESCE(NOT ch.anchor_verified OR ${registeredAt}::timestamptz < ch.dispute_closes_at,
                    false) AS "windowOpen",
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
                    '[]'::jsonb) AS replaced,
           (SELECT a.id FROM attachments a
             WHERE a.added_change_id = ch.id OR a.removed_change_id = ch.id) AS "attachmentId"
      FROM card_changes ch
     WHERE ch.card_id = ${cardId}::uuid
       AND ch.sequence > ${context.lastChangeSequence}
     ORDER BY ch.sequence`;
}

/** The database clock as text, at full precision: what the objection stores as `registered_at`. */
async function registrationTime(db: PolicyDb): Promise<string> {
  const [row] = await db.$queryRaw<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
  if (row === undefined) throw new Error('clock_timestamp() returned no row.');
  return row.at;
}

/** What `classifyStale` answers when the command runs: the later changes and the read's time. */
export interface Classified {
  readonly later: readonly LaterChange[];
  /**
   * The time the window was judged at; the one a conflict found afterwards (the status or an
   * assignment that changed since the base) is registered at. Null when nothing was read.
   */
  readonly registeredAt: string | null;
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
}

/**
 * Steps 2 to 5 for the command based on the version of its verified `context`, read under the
 * card's row lock. Returns the changes recorded since, oldest first (none at the current version)
 * when the command runs. Throws ConflictFound for a conflict with a change that can still be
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
  if (expectedVersion === currentVersion) {
    return { later: [], registeredAt: null, refusalAtBase: null };
  }
  if (expectedVersion > currentVersion) throw new ApiException('STALE_REFRESH');
  const registeredAt = await registrationTime(db);
  const later = await laterChanges(db, cardId, context, registeredAt);
  const refusalAtBase = judge.refusedAtBase?.(later) ?? null;
  if (refusalAtBase === null) {
    const cause = judge.invalidatedBy?.(later);
    if (cause !== undefined) settleConflict([cause], registeredAt);
    const overlapping = later.filter((change) =>
      writeSetOf(change).some((element) => writes.some((written) => overlaps(element, written))),
    );
    if (overlapping.length > 0) settleConflict(overlapping, registeredAt);
  }
  return { later, registeredAt, refusalAtBase };
}

/**
 * 409 STALE_REFRESH when the command based on the version of its verified `context` overlaps a
 * change recorded after the context's last change sequence, or names a version the card never had.
 * Read under the card's row lock. Returns the changes recorded since, oldest first (none at the
 * current version).
 */
export async function refuseStale(
  db: PolicyDb,
  cardId: string,
  currentVersion: number,
  context: VerifiedContext,
  writes: readonly WriteElement[],
): Promise<readonly LaterChange[]> {
  const expectedVersion = context.version;
  if (expectedVersion === currentVersion) return [];
  const later =
    expectedVersion > currentVersion
      ? []
      : await laterChanges(db, cardId, context, await registrationTime(db));
  if (isStale(expectedVersion, currentVersion, later, writes)) {
    throw new ApiException('STALE_REFRESH');
  }
  return later;
}
