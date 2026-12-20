// The per-path table (System Design §4.8.3): every command and job path that
// has code, with its lock chain top down, whether it advances `boardRevision`, what it invalidates
// for realtime clients, and the holds and admission checks it applies. `lock-paths.e2e-spec.ts`
// runs every row's path with the lock events captured and compares them with the row; a path's
// own spec may do the same:
//
//   const locks: PathLock[] = [];
//   useTransactionHooks({
//     beforeLock: ({ label, level, table, mode }) => {
//       if (label === 'card.create') locks.push({ level, table, mode });
//     },
//   });
//   ... run the path ...
//   expect(locks).toEqual(PATHS['card.create'].locks);
//
// A path that is added or changed gets its row here, and its runner in lock-paths.e2e-spec.ts.
import type { LockLevel, LockMode } from '../../src/common/database/lock-order';

export interface PathLock {
  readonly level: LockLevel;
  readonly table: string;
  readonly mode: LockMode;
}

/** Who an event is for, by the role they hold on the card after the command. */
export interface PathNotification {
  readonly event:
    | 'ASSIGNED'
    | 'SUBMITTED_FOR_REVIEW'
    | 'REVISION_REQUESTED'
    | 'APPROVED'
    | 'CARD_INFO_CHANGED'
    | 'CARD_CANCELLED'
    | 'CONFLICT_WARNING'
    | 'CONFLICT_DETECTED'
    | 'MANUAL_DISPUTE_SUBMITTED'
    | 'DISPUTE_RESOLVED';
  /** `target actor` is the person whose change the conflict is against; `workspace owner` is any active owner. */
  readonly to: 'assignee' | 'reviewer' | 'target actor' | 'workspace owner';
}

export interface CardPath {
  /**
   * The transaction label, when it is not the row's key: one label can name several paths, such
   * as a command at organization and at workspace scope, or a lock taken only in one case.
   */
  readonly label?: string;
  /** The lock requests in order, as runInTransaction's beforeLock hook reports them. */
  readonly locks: readonly PathLock[];
  /** Whether an applied run advances the board's `boardRevision` by one. */
  readonly advancesBoardRevision: boolean;
  /**
   * The scopes whose clients must refetch after COMMIT, as an applied run of the row signals
   * them; `notifications` is the badge signal of each person who is told (a row with `notifies`)
   * or who reads one.
   */
  readonly invalidates: readonly (
    'organization' | 'workspace' | 'board' | 'card' | 'notifications'
  )[];
  /**
   * Whether an applied run also re-authorizes the sockets of the person whose access changed
   * (System Design §4.8.3, "Realtime revocation"), before its signals are sent. Absent: no.
   */
  readonly revokes?: boolean;
  /**
   * The holds and admission checks, by the error code each one answers. A path outside the card
   * module names only the state of the workspace or the board it is admitted in: holds, cases and
   * deletion requests are card states.
   */
  readonly checks: readonly string[];
  /**
   * The notifications an applied run writes (FR-25), by event and recipient role; the actor is
   * left out of a run, so a role the actor holds writes none. `[]` for a path that tells no one.
   */
  readonly notifies: readonly PathNotification[];
}

/** The lock chain of a card write (System Design §4.8.3 "Workflow, metadata, assignment, cancel"). */
const CARD_WRITE_LOCKS = [
  { level: 'organization', table: 'organizations', mode: 'SHARE' },
  { level: 'workspace', table: 'workspaces', mode: 'SHARE' },
  // FOR UPDATE: the positions of both columns and the revision.
  { level: 'board', table: 'boards', mode: 'UPDATE' },
  { level: 'card', table: 'cards', mode: 'UPDATE' },
] as const satisfies readonly PathLock[];

const WINDOW_JOB_LOCKS = [
  { level: 'board', table: 'boards', mode: 'UPDATE' },
  { level: 'card', table: 'cards', mode: 'UPDATE' },
] as const satisfies readonly PathLock[];

const CASE_ROW_UPDATE = {
  level: 'entity',
  table: 'dispute_cases',
  mode: 'UPDATE',
} as const satisfies PathLock;

/** Claim and transfer (System Design §4.8.3): the board stays shared, then the card and the case. */
const CASE_HANDLER_LOCKS = [
  { level: 'organization', table: 'organizations', mode: 'SHARE' },
  { level: 'workspace', table: 'workspaces', mode: 'SHARE' },
  { level: 'board', table: 'boards', mode: 'SHARE' },
  { level: 'card', table: 'cards', mode: 'UPDATE' },
  CASE_ROW_UPDATE,
] as const satisfies readonly PathLock[];

/**
 * The lock chain of a comment command and of a finalization: the board stays shared, comments and
 * files are not summary-visible.
 */
const COMMENT_LOCKS = (card: LockMode) =>
  [
    { level: 'organization', table: 'organizations', mode: 'SHARE' },
    { level: 'workspace', table: 'workspaces', mode: 'SHARE' },
    { level: 'board', table: 'boards', mode: 'SHARE' },
    { level: 'card', table: 'cards', mode: card },
  ] as const satisfies readonly PathLock[];
const COMMENT_ROW = { level: 'entity', table: 'comments', mode: 'UPDATE' } as const;

/** A workflow transition (FR-16), held while an assignment is invalid (FR-20). */
const TRANSITION: CardPath = {
  locks: CARD_WRITE_LOCKS,
  advancesBoardRevision: true,
  invalidates: ['board', 'card'],
  checks: [
    'FORBIDDEN',
    'WORKSPACE_NOT_ACTIVE',
    'BOARD_ARCHIVED',
    'CARD_BEING_DELETED',
    'ASSIGNMENT_ON_HOLD',
    'STALE_REFRESH',
    'STALE_FINAL',
    'CARD_UNDER_CASE',
    'CARD_DELETION_PENDING',
    'CARD_TRANSITION_NOT_ALLOWED',
  ],
  notifies: [],
};

export const CARD_PATHS = {
  'card.create': {
    locks: [
      { level: 'organization', table: 'organizations', mode: 'SHARE' },
      // FOR UPDATE: the first-card marker, which a review policy change reads under this lock.
      { level: 'workspace', table: 'workspaces', mode: 'UPDATE' },
      // FOR UPDATE: the position at the end of the column and the revision.
      { level: 'board', table: 'boards', mode: 'UPDATE' },
    ],
    advancesBoardRevision: true,
    invalidates: ['board', 'notifications'],
    checks: ['FORBIDDEN', 'WORKSPACE_NOT_ACTIVE', 'BOARD_ARCHIVED', 'ASSIGNMENT_INVALID'],
    // FR-25: a person named at creation is newly assigned.
    notifies: [
      { event: 'ASSIGNED', to: 'assignee' },
      { event: 'ASSIGNED', to: 'reviewer' },
    ],
  },
  'card.start': TRANSITION,
  'card.submit': {
    ...TRANSITION,
    invalidates: ['board', 'card', 'notifications'],
    notifies: [{ event: 'SUBMITTED_FOR_REVIEW', to: 'reviewer' }],
  },
  'card.complete': TRANSITION,
  'card.begin-review': TRANSITION,
  'card.request-revision': {
    ...TRANSITION,
    invalidates: ['board', 'card', 'notifications'],
    notifies: [{ event: 'REVISION_REQUESTED', to: 'assignee' }],
  },
  'card.approve': {
    ...TRANSITION,
    invalidates: ['board', 'card', 'notifications'],
    notifies: [{ event: 'APPROVED', to: 'assignee' }],
  },
  // FR-32: any Workspace Owner; the hold of an invalid assignment does not stop it (cancellation
  // of a held card is allowed).
  'card.cancel': {
    ...TRANSITION,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'CARD_DELETION_PENDING',
      'CARD_TRANSITION_NOT_ALLOWED',
    ],
    notifies: [
      { event: 'CARD_CANCELLED', to: 'assignee' },
      { event: 'CARD_CANCELLED', to: 'reviewer' },
    ],
  },
  // FR-33: a Workspace Owner asks to delete a card that was never started. The chain is the
  // workflow's; the request moves the card's version and the board revision, and tells no one.
  'card.request-deletion': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'DELETION_NOT_ALLOWED',
    ],
    notifies: [],
  },
  // FR-15. A description-only edit holds the board row FOR UPDATE too and does not advance the
  // revision: the board summary does not show the description.
  'card.edit-metadata': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'ASSIGNMENT_ON_HOLD',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'CARD_DELETION_PENDING',
      'CARD_FIELDS_LOCKED',
      'CARD_UNCHANGED',
    ],
    notifies: [
      { event: 'CARD_INFO_CHANGED', to: 'assignee' },
      { event: 'CARD_INFO_CHANGED', to: 'reviewer' },
    ],
  },
  // FR-20: an owner replaces an assignment on hold; replacement is how a hold ends, so the hold
  // does not stop it.
  'card.replace-assignment': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'NOT_CASE_HANDLER',
      'CARD_DELETION_PENDING',
      'REPLACEMENT_NOT_ALLOWED',
      'ASSIGNMENT_INVALID',
    ],
    // The new holder only (FR-25); the scene replaces the assignee.
    notifies: [{ event: 'ASSIGNED', to: 'assignee' }],
  },
  // FR-39: an owner moves a card within its column. The card lock covers every card of that
  // column, in ID order (System Design §4.8.3 "Reorder"). It writes no card change, but the
  // details of the column's cards show their positions. A move changes no status, so the hold of
  // an invalid assignment does not stop it. Only the moved card gets a `card` signal: the board
  // signal's new revision makes a client refetch the summary, which carries every position.
  'card.move': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'CARD_UNDER_CASE',
      'CARD_DELETION_PENDING',
      'ORDER_STALE',
    ],
    notifies: [],
  },
  // System Design §4.8.2 step 4, §4.8.3 "Objection registration": a command that conflicts with a
  // change that can still be disputed is recorded in its own transaction, under its own label (a
  // cancellation here), with the chain of a card write. The card lock keeps a second opener out;
  // opening the case advances the revision, because an open case is summary-visible.
  'card.conflict.open': {
    label: 'card.cancel',
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: ['FORBIDDEN', 'WORKSPACE_NOT_ACTIVE', 'BOARD_ARCHIVED', 'CARD_BEING_DELETED'],
    notifies: [
      { event: 'CONFLICT_WARNING', to: 'target actor' },
      { event: 'CONFLICT_DETECTED', to: 'workspace owner' },
    ],
  },
  // Joining the open case adds its row lock after the card's. It leaves the revision as it is,
  // unless the change it puts under the case is the card's outcome, whose finality is
  // summary-visible (the `(outcome)` row).
  'card.conflict.join': {
    label: 'card.cancel',
    locks: [...CARD_WRITE_LOCKS, { level: 'entity', table: 'dispute_cases', mode: 'UPDATE' }],
    advancesBoardRevision: false,
    invalidates: ['board', 'card', 'notifications'],
    checks: ['FORBIDDEN', 'WORKSPACE_NOT_ACTIVE', 'BOARD_ARCHIVED', 'CARD_BEING_DELETED'],
    notifies: [
      { event: 'CONFLICT_WARNING', to: 'target actor' },
      { event: 'CONFLICT_DETECTED', to: 'workspace owner' },
    ],
  },
  'card.conflict.join (outcome)': {
    label: 'card.cancel',
    locks: [...CARD_WRITE_LOCKS, { level: 'entity', table: 'dispute_cases', mode: 'UPDATE' }],
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: ['FORBIDDEN', 'WORKSPACE_NOT_ACTIVE', 'BOARD_ARCHIVED', 'CARD_BEING_DELETED'],
    notifies: [
      { event: 'CONFLICT_WARNING', to: 'target actor' },
      { event: 'CONFLICT_DETECTED', to: 'workspace owner' },
    ],
  },
  // FR-36, System Design §4.4: a manual dispute takes the chain of a card write and then registers
  // at the card's gate. It is allowed while the card is under a case, so it has no CARD_UNDER_CASE
  // check: it opens a MANUAL case or joins the open one. Every active owner is told but the
  // submitter, who is an assignee or reviewer and may also be an owner.
  'card.dispute': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_FINAL',
    ],
    // The path's scene has two active owners: each is told once.
    notifies: [
      { event: 'MANUAL_DISPUTE_SUBMITTED', to: 'workspace owner' },
      { event: 'MANUAL_DISPUTE_SUBMITTED', to: 'workspace owner' },
    ],
  },
  'card.dispute (join)': {
    label: 'card.dispute',
    locks: [...CARD_WRITE_LOCKS, { level: 'entity', table: 'dispute_cases', mode: 'UPDATE' }],
    advancesBoardRevision: false,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_FINAL',
    ],
    // The path's scene has two active owners: each is told once.
    notifies: [
      { event: 'MANUAL_DISPUTE_SUBMITTED', to: 'workspace owner' },
      { event: 'MANUAL_DISPUTE_SUBMITTED', to: 'workspace owner' },
    ],
  },
  // Joining with a dispute of the card's outcome moves the outcome's finality on the summary.
  'card.dispute (join, outcome)': {
    label: 'card.dispute',
    locks: [...CARD_WRITE_LOCKS, { level: 'entity', table: 'dispute_cases', mode: 'UPDATE' }],
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_FINAL',
    ],
    // The path's scene has two active owners: each is told once.
    notifies: [
      { event: 'MANUAL_DISPUTE_SUBMITTED', to: 'workspace owner' },
      { event: 'MANUAL_DISPUTE_SUBMITTED', to: 'workspace owner' },
    ],
  },
  // FR-37 (System Design §4.8.3 "Claim, transfer, handler release"): the card FOR UPDATE under a shared board, then the
  // case row, so the claim waits for a card write and for another claim. The board revision does
  // not move: the summary shows no handler. Only the case's card is signalled.
  'case.claim': {
    locks: CASE_HANDLER_LOCKS,
    advancesBoardRevision: false,
    invalidates: ['card'],
    checks: ['FORBIDDEN', 'CASE_CLOSED', 'CASE_ALREADY_CLAIMED', 'CARD_BEING_DELETED'],
    notifies: [],
  },
  'case.transfer': {
    locks: CASE_HANDLER_LOCKS,
    advancesBoardRevision: false,
    invalidates: ['card'],
    checks: [
      'FORBIDDEN',
      'CASE_CLOSED',
      'NOT_CASE_HANDLER',
      'TRANSFER_TARGET_INVALID',
      'CARD_BEING_DELETED',
    ],
    notifies: [],
  },
  // FR-30 (System Design §4.8.3 "Objection registration, case closure"): the chain of a card write,
  // then the case row, so a decision waits for a registration in flight. It closes the case and
  // settles the challenged changes, which the summary shows, so the board revision moves. The
  // participants are told but the decider; the scene's decider is the owner who submitted the
  // conflict, so the assignee and the reviewer are the recipients.
  'case.resolve': {
    locks: [...CARD_WRITE_LOCKS, CASE_ROW_UPDATE],
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'CASE_CLOSED',
      'NOT_CASE_HANDLER',
      'PREVIEW_STALE',
      'RESOLUTION_NOT_APPLICABLE',
    ],
    notifies: [
      { event: 'DISPUTE_RESOLVED', to: 'assignee' },
      { event: 'DISPUTE_RESOLVED', to: 'reviewer' },
    ],
  },
  // FR-37: the handler of an open case replaces an invalid assignment. The case row is locked
  // after the card and takes a revision; the status and the case stay as they were.
  'card.replace-assignment (repair)': {
    label: 'card.replace-assignment',
    locks: [...CARD_WRITE_LOCKS, CASE_ROW_UPDATE],
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'NOT_CASE_HANDLER',
      'REPLACEMENT_NOT_ALLOWED',
      'ASSIGNMENT_INVALID',
      'CARD_DELETION_PENDING',
    ],
    notifies: [{ event: 'ASSIGNED', to: 'assignee' }],
  },
  // FR-23 (System Design §4.8.3 "Comment create"): every level FOR SHARE, the card included, so
  // new comments on one card do not wait for each other. It records no change and is not
  // summary-visible. The hold of an invalid assignment does not stop a comment (FR-20).
  // B10.6: the worker's two window jobs take the command's chain below the workspace (System
  // Design §4.8.3 "Finalizer, anchor verification"); the worker sends no realtime signal. The
  // finalizer moves the board revision when the finalized change is the card's outcome; the
  // anchor, when it moves the deadline of the outcome or of an active deletion request, which
  // the summary shows (BG.2).
  'job.VERIFY_CHANGE_ANCHOR': {
    locks: WINDOW_JOB_LOCKS,
    advancesBoardRevision: false,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  'job.VERIFY_CHANGE_ANCHOR (summary-visible extension)': {
    label: 'job.VERIFY_CHANGE_ANCHOR',
    locks: WINDOW_JOB_LOCKS,
    advancesBoardRevision: true,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  'job.FINALIZE_CHANGE_WINDOW': {
    locks: WINDOW_JOB_LOCKS,
    advancesBoardRevision: true,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  // System Design §5.4.2 step 1, §4.8.3 "Purge authorization and final purge": the finalizer of a
  // deletion request's window authorizes the purge under the whole chain, and the board's
  // revision moves with the request's status.
  'job.FINALIZE_CHANGE_WINDOW (purge authorization)': {
    label: 'job.FINALIZE_CHANGE_WINDOW',
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  // System Design §5.4.2 step 5, §4.8.3 "Purge authorization and final purge": the purge takes
  // the whole chain and then the job's own row, which it checks for the lease it claimed (the
  // fence). It deletes the card, so the board's revision moves; the worker sends no signal.
  'job.PURGE_CARD': {
    locks: [...CARD_WRITE_LOCKS, { level: 'entity', table: 'jobs', mode: 'UPDATE' }],
    advancesBoardRevision: true,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  // FR-22, System Design §5.2: the upload cleanup locks only the attempt row, which a finalization
  // locks with its UPDATE to FINALIZED; no client shows an attempt, so nothing is signalled.
  'job.CLEAN_UPLOAD_ATTEMPT': {
    locks: [{ level: 'entity', table: 'upload_attempts', mode: 'UPDATE' }],
    advancesBoardRevision: false,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  // System Design §4.8.3 "Retained-file cleanup": the card FOR SHARE, which an objection
  // registration holds FOR UPDATE, then the file; the history shows the file's state, but the
  // worker sends no signal.
  'job.CLEAN_RETAINED_FILE': {
    locks: [
      { level: 'card', table: 'cards', mode: 'SHARE' },
      { level: 'entity', table: 'attachments', mode: 'UPDATE' },
    ],
    advancesBoardRevision: false,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  'comment.create': {
    locks: COMMENT_LOCKS('SHARE'),
    advancesBoardRevision: false,
    invalidates: ['card'],
    checks: ['FORBIDDEN', 'WORKSPACE_NOT_ACTIVE', 'BOARD_ARCHIVED', 'CARD_BEING_DELETED'],
    notifies: [],
  },
  // "Comment edit, delete": the card FOR UPDATE, which assigns the change sequence, then the
  // comment row FOR UPDATE. The comment's own changes decide the classification (§4.8.2).
  'comment.edit': {
    locks: [...COMMENT_LOCKS('UPDATE'), COMMENT_ROW],
    advancesBoardRevision: false,
    invalidates: ['card'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'COMMENT_UNCHANGED',
    ],
    notifies: [],
  },
  'comment.delete': {
    locks: [...COMMENT_LOCKS('UPDATE'), COMMENT_ROW],
    advancesBoardRevision: false,
    invalidates: ['card'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
    ],
    notifies: [],
  },
  // FR-22, System Design §5.2: the upload attempt reads the card in a READ ONLY snapshot and locks
  // nothing; it writes only its attempt row, which no client shows. Upload finalization checks
  // every rule again under the card lock.
  'attachment.upload': {
    locks: [],
    advancesBoardRevision: false,
    invalidates: [],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'ASSIGNMENT_ON_HOLD',
      'ATTACHMENTS_LOCKED',
      'CARD_BEING_DELETED',
      'ATTACHMENT_LIMIT_REACHED',
    ],
    notifies: [],
  },
  // FR-22 (System Design §4.8.3 "Upload finalization"): the board FOR SHARE, as files are not
  // summary-visible; the card FOR UPDATE, which takes the change sequence and makes the count of
  // active files exact. The copy to the final key runs before the transaction, with no lock held.
  'attachment.finalize': {
    locks: COMMENT_LOCKS('UPDATE'),
    advancesBoardRevision: false,
    invalidates: ['card'],
    checks: [
      'FORBIDDEN',
      'CARD_BEING_DELETED',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'ASSIGNMENT_ON_HOLD',
      'ATTACHMENTS_LOCKED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'CARD_DELETION_PENDING',
      'UPLOAD_ATTEMPT_UNUSABLE',
      'ATTACHMENT_LIMIT_REACHED',
    ],
    notifies: [],
  },
  // System Design §4.8.2 step 4, §4.8.3 "Objection registration": a comment edit or delete that
  // conflicts with a change that can still be disputed. It first runs with the board shared and
  // finds the conflict; a shared lock cannot be raised, so it rolls back and runs again with the
  // board FOR UPDATE (the objection chain), where it is classified again. Both runs carry the
  // label of the command. The proposer is the comment's author, who made the target change too,
  // so only the owners are told. Opening the case advances the revision; joining does not.
  'comment.conflict.open': {
    label: 'comment.edit',
    locks: [...COMMENT_LOCKS('UPDATE'), COMMENT_ROW, ...CARD_WRITE_LOCKS, COMMENT_ROW],
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'COMMENT_UNCHANGED',
    ],
    notifies: [{ event: 'CONFLICT_DETECTED', to: 'workspace owner' }],
  },
  'comment.conflict.join': {
    label: 'comment.edit',
    locks: [
      ...COMMENT_LOCKS('UPDATE'),
      COMMENT_ROW,
      ...CARD_WRITE_LOCKS,
      COMMENT_ROW,
      { level: 'entity', table: 'dispute_cases', mode: 'UPDATE' },
    ],
    advancesBoardRevision: false,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'CARD_BEING_DELETED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'COMMENT_UNCHANGED',
    ],
    notifies: [{ event: 'CONFLICT_DETECTED', to: 'workspace owner' }],
  },
  // The same two runs for a file removal; the file is changed by the assignee and the removal is
  // the owner's, so the assignee is warned. A card under a case freezes file commands, never
  // comments (FR-23).
  'attachment.conflict.open': {
    label: 'attachment.remove',
    locks: [...COMMENT_LOCKS('UPDATE'), ...CARD_WRITE_LOCKS],
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'CARD_BEING_DELETED',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'ASSIGNMENT_ON_HOLD',
      'ATTACHMENTS_LOCKED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'ATTACHMENT_NOT_ACTIVE',
    ],
    notifies: [{ event: 'CONFLICT_WARNING', to: 'target actor' }],
  },
  // Joining leaves the revision, unless the change put under the case is the card's outcome (the
  // `(outcome)` row), as for a card command.
  'attachment.conflict.join': {
    label: 'attachment.remove',
    locks: [
      ...COMMENT_LOCKS('UPDATE'),
      ...CARD_WRITE_LOCKS,
      { level: 'entity', table: 'dispute_cases', mode: 'UPDATE' },
    ],
    advancesBoardRevision: false,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'CARD_BEING_DELETED',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'ASSIGNMENT_ON_HOLD',
      'ATTACHMENTS_LOCKED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'ATTACHMENT_NOT_ACTIVE',
    ],
    notifies: [{ event: 'CONFLICT_WARNING', to: 'target actor' }],
  },
  'attachment.conflict.join (outcome)': {
    label: 'attachment.remove',
    locks: [
      ...COMMENT_LOCKS('UPDATE'),
      ...CARD_WRITE_LOCKS,
      { level: 'entity', table: 'dispute_cases', mode: 'UPDATE' },
    ],
    advancesBoardRevision: true,
    invalidates: ['board', 'card', 'notifications'],
    checks: [
      'FORBIDDEN',
      'CARD_BEING_DELETED',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'ASSIGNMENT_ON_HOLD',
      'ATTACHMENTS_LOCKED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'ATTACHMENT_NOT_ACTIVE',
    ],
    notifies: [{ event: 'CONFLICT_WARNING', to: 'target actor' }],
  },
  // FR-22: the chain of "Upload finalization" (System Design §4.8.3), because a removal is a card
  // change of the same kind: the board FOR SHARE, the card FOR UPDATE, which takes the change
  // sequence. The object is kept (retention), so no storage call runs.
  'attachment.remove': {
    locks: COMMENT_LOCKS('UPDATE'),
    advancesBoardRevision: false,
    invalidates: ['card'],
    checks: [
      'FORBIDDEN',
      'CARD_BEING_DELETED',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'ASSIGNMENT_ON_HOLD',
      'ATTACHMENTS_LOCKED',
      'STALE_REFRESH',
      'STALE_FINAL',
      'CARD_UNDER_CASE',
      'CARD_DELETION_PENDING',
      'ATTACHMENT_NOT_ACTIVE',
    ],
    notifies: [],
  },
} as const satisfies Record<string, CardPath>;

const ORGANIZATION_UPDATE = {
  level: 'organization',
  table: 'organizations',
  mode: 'UPDATE',
} as const satisfies PathLock;
const ORGANIZATION_SHARE = { ...ORGANIZATION_UPDATE, mode: 'SHARE' } as const satisfies PathLock;
const WORKSPACE_UPDATE = {
  level: 'workspace',
  table: 'workspaces',
  mode: 'UPDATE',
} as const satisfies PathLock;
const WORKSPACE_SHARE = { ...WORKSPACE_UPDATE, mode: 'SHARE' } as const satisfies PathLock;
const EPISODE_UPDATE = {
  level: 'entity',
  table: 'workspace_memberships',
  mode: 'UPDATE',
} as const satisfies PathLock;
const INVITATION_UPDATE = {
  level: 'entity',
  table: 'invitations',
  mode: 'UPDATE',
} as const satisfies PathLock;
const USER_UPDATE = { level: 'entity', table: 'users', mode: 'UPDATE' } as const satisfies PathLock;
const USER_SHARE = { ...USER_UPDATE, mode: 'SHARE' } as const satisfies PathLock;

/** A path that writes no row of the hierarchy and changes nothing a client shows. */
const UNLOCKED: CardPath = {
  locks: [],
  advancesBoardRevision: false,
  invalidates: [],
  checks: [],
  notifies: [],
};
/** A path that locks one user row and changes nothing a client shows. */
const userPath = (lock: PathLock): CardPath => ({ ...UNLOCKED, locks: [lock] });

/**
 * A membership change at organization scope (System Design §4.8.3, "Membership removal, ..."):
 * the organization row, then the rows of every workspace where the person holds a current
 * episode, in ID order; the episodes themselves are written by one UPDATE each, unlocked.
 */
const ORGANIZATION_MEMBERSHIP: CardPath = {
  locks: [ORGANIZATION_UPDATE, WORKSPACE_UPDATE],
  advancesBoardRevision: false,
  // The organization, and every workspace where the person holds an episode.
  invalidates: ['organization', 'workspace'],
  revokes: true,
  checks: [],
  notifies: [],
};
/** The same at workspace scope: one workspace, then the episode the command names. */
const WORKSPACE_MEMBERSHIP: CardPath = {
  ...ORGANIZATION_MEMBERSHIP,
  locks: [ORGANIZATION_UPDATE, WORKSPACE_UPDATE, EPISODE_UPDATE],
  invalidates: ['workspace'],
};
/**
 * An invitation at organization scope: the organization row, then the invitation row. The
 * organization's invitation list changes, so its readers refetch.
 */
const ORGANIZATION_INVITATION: CardPath = {
  locks: [ORGANIZATION_UPDATE, INVITATION_UPDATE],
  advancesBoardRevision: false,
  invalidates: ['organization'],
  checks: [],
  notifies: [],
};
/** The same at workspace scope, with its workspace row between the two. */
const WORKSPACE_INVITATION: CardPath = {
  ...ORGANIZATION_INVITATION,
  locks: [ORGANIZATION_UPDATE, WORKSPACE_UPDATE, INVITATION_UPDATE],
  invalidates: ['workspace'],
};
/** Workspace settings and reviewer eligibility: the workspace row exclusively, under a shared organization. */
const WORKSPACE_SETTINGS: CardPath = {
  locks: [ORGANIZATION_SHARE, WORKSPACE_UPDATE],
  advancesBoardRevision: false,
  invalidates: ['workspace'],
  checks: [],
  notifies: [],
};

/**
 * The paths of B2 to B5. None advances a board revision: governance changes reach the boards
 * through the post-commit invalidation (System Design §4.8.3, "Board revision").
 */
const GOVERNANCE_AND_ACCOUNT_PATHS = {
  // B3: organizations.
  // A new organization: no other client shows it yet.
  'organization.create': UNLOCKED,
  'organization.update': {
    locks: [ORGANIZATION_UPDATE],
    advancesBoardRevision: false,
    invalidates: ['organization'],
    checks: [],
    notifies: [],
  },
  'membership.remove (organization)': { ...ORGANIZATION_MEMBERSHIP, label: 'membership.remove' },
  'membership.deactivate (organization)': {
    ...ORGANIZATION_MEMBERSHIP,
    label: 'membership.deactivate',
  },
  'membership.reactivate (organization)': {
    ...ORGANIZATION_MEMBERSHIP,
    label: 'membership.reactivate',
  },
  'membership.leave (organization)': { ...ORGANIZATION_MEMBERSHIP, label: 'membership.leave' },
  // The release of a handler's open cases (FR-37) is one more lock, taken inside the same
  // transaction after the episode is written.
  'membership.remove (organization, handler)': {
    ...ORGANIZATION_MEMBERSHIP,
    label: 'membership.remove',
    locks: [...ORGANIZATION_MEMBERSHIP.locks, CASE_ROW_UPDATE],
  },
  'membership.remove (workspace)': { ...WORKSPACE_MEMBERSHIP, label: 'membership.remove' },
  'membership.deactivate (workspace)': { ...WORKSPACE_MEMBERSHIP, label: 'membership.deactivate' },
  'membership.reactivate (workspace)': { ...WORKSPACE_MEMBERSHIP, label: 'membership.reactivate' },
  'membership.leave (workspace)': { ...WORKSPACE_MEMBERSHIP, label: 'membership.leave' },
  'membership.remove (workspace, handler)': {
    ...WORKSPACE_MEMBERSHIP,
    label: 'membership.remove',
    locks: [...WORKSPACE_MEMBERSHIP.locks, CASE_ROW_UPDATE],
  },
  // A new invitation locks no invitation row; a pending one for the same address, scope and role
  // is locked and returned as it is.
  'invitation.create (organization)': {
    ...ORGANIZATION_INVITATION,
    label: 'invitation.create',
    locks: [ORGANIZATION_UPDATE],
  },
  // The pending invitation is returned as it is: nothing changed, so nothing is signalled.
  'invitation.create (organization, pending)': {
    ...ORGANIZATION_INVITATION,
    label: 'invitation.create',
    invalidates: [],
  },
  'invitation.create (workspace)': {
    ...WORKSPACE_INVITATION,
    label: 'invitation.create',
    locks: [ORGANIZATION_UPDATE, WORKSPACE_UPDATE],
    checks: ['WORKSPACE_NOT_ACTIVE'],
  },
  'invitation.create (workspace, pending)': {
    ...WORKSPACE_INVITATION,
    label: 'invitation.create',
    invalidates: [],
    checks: ['WORKSPACE_NOT_ACTIVE'],
  },
  'invitation.cancel (organization)': { ...ORGANIZATION_INVITATION, label: 'invitation.cancel' },
  'invitation.cancel (workspace)': { ...WORKSPACE_INVITATION, label: 'invitation.cancel' },
  'invitation.resend (organization)': { ...ORGANIZATION_INVITATION, label: 'invitation.resend' },
  'invitation.resend (workspace)': { ...WORKSPACE_INVITATION, label: 'invitation.resend' },
  'invitation.accept (organization)': {
    ...ORGANIZATION_INVITATION,
    label: 'invitation.accept',
    revokes: true,
  },
  // The recipient may join the organization too, so its member list changes with the workspace's.
  'invitation.accept (workspace)': {
    ...WORKSPACE_INVITATION,
    label: 'invitation.accept',
    invalidates: ['organization', 'workspace'],
    revokes: true,
  },
  // B3 and B4: workspaces and boards.
  'workspace.create': { ...UNLOCKED, locks: [ORGANIZATION_SHARE], invalidates: ['organization'] },
  'workspace.update': WORKSPACE_SETTINGS,
  'workspace.labels': WORKSPACE_SETTINGS,
  'workspace.reviewer_grant': {
    ...WORKSPACE_SETTINGS,
    locks: [ORGANIZATION_SHARE, WORKSPACE_UPDATE, EPISODE_UPDATE],
    revokes: true,
  },
  'workspace.reviewer_revoke': {
    ...WORKSPACE_SETTINGS,
    locks: [ORGANIZATION_SHARE, WORKSPACE_UPDATE, EPISODE_UPDATE],
    revokes: true,
  },
  'board.create': {
    ...UNLOCKED,
    locks: [ORGANIZATION_SHARE, WORKSPACE_SHARE],
    // The new board has no subscriber; the workspace's board list is what changed.
    invalidates: ['workspace'],
  },
  'board.update': {
    locks: [
      ORGANIZATION_SHARE,
      WORKSPACE_SHARE,
      { level: 'board', table: 'boards', mode: 'UPDATE' },
    ],
    advancesBoardRevision: false,
    // The workspace's board list shows the name too.
    invalidates: ['board', 'workspace'],
    checks: ['BOARD_ARCHIVED'],
    notifies: [],
  },
  // The eligibility is read under the board lock with every card of the board shared (FR-34, Q-07).
  'board.archive': {
    locks: [
      ORGANIZATION_SHARE,
      WORKSPACE_SHARE,
      { level: 'board', table: 'boards', mode: 'UPDATE' },
      { level: 'card', table: 'cards', mode: 'SHARE' },
    ],
    advancesBoardRevision: true,
    invalidates: ['board', 'workspace'],
    checks: ['BOARD_ARCHIVED', 'BOARD_NOT_ARCHIVABLE'],
    notifies: [],
  },
  'board.restore': {
    locks: [
      ORGANIZATION_SHARE,
      WORKSPACE_SHARE,
      { level: 'board', table: 'boards', mode: 'UPDATE' },
    ],
    advancesBoardRevision: true,
    invalidates: ['board', 'workspace'],
    checks: ['BOARD_NOT_ARCHIVED'],
    notifies: [],
  },
  // The caller's own view setting; no other client shows it.
  'board.preference': { ...UNLOCKED, locks: [ORGANIZATION_SHARE] },
  // B2: accounts and sessions. A user row is not in the hierarchy; it is the only row locked.
  'auth.register': UNLOCKED,
  'auth.login': userPath(USER_SHARE),
  // Autocommit: revokes the session row, no transaction.
  'auth.logout': UNLOCKED,
  'auth.email-verification.confirm': userPath(USER_UPDATE),
  'auth.email-verification.resend': UNLOCKED,
  'auth.password-reset.request': UNLOCKED,
  'auth.password-reset.confirm': userPath(USER_UPDATE),
  'auth.password.change': userPath(USER_UPDATE),
  'auth.password.add': userPath(USER_UPDATE),
  'auth.google.link-start': UNLOCKED,
  'auth.google.link': userPath(USER_UPDATE),
  // A sign-up inserts its rows; signing in to an existing account reads its user row shared.
  'auth.google (new account)': { ...UNLOCKED, label: 'auth.google' },
  'auth.google (existing account)': { ...userPath(USER_SHARE), label: 'auth.google' },
  // B2 jobs: the claim locks its job rows with FOR UPDATE SKIP LOCKED in its own SQL, which is
  // outside the hierarchy; the handler and the result write run in autocommit.
  'jobs.claim': UNLOCKED,
  'job.SEND_EMAIL': UNLOCKED,
  // B11.7: the daily journal check reads deletion records in autocommit and heads journal entries.
  'job.CHECK_DELETION_JOURNAL': UNLOCKED,
  // B11.10: the replay step of the restore tool, for a removed Workspace Owner who handles an open
  // case. Every lock is taken before any write, one request per level: the organization, the
  // workspaces of the person's current episodes, those episodes, the open cases the person handles;
  // each handler release then locks its cases again (rows already held). No client listens while
  // the tool runs, so nothing is signalled.
  'restore.replay': {
    ...UNLOCKED,
    locks: [
      ORGANIZATION_UPDATE,
      WORKSPACE_UPDATE,
      EPISODE_UPDATE,
      CASE_ROW_UPDATE,
      CASE_ROW_UPDATE,
    ],
  },
  // B11.11: step 4 of the restore tool purges a journaled card under the chain of the purge job,
  // without the job's own row: the tool has no job, and the worker is stopped while it runs.
  'restore.purge': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  // B11.11: step 7 of the restore tool takes the anchor job's chain for every unverified change at
  // once, one request per level; a deadline does not move the board revision.
  'restore.anchors': {
    locks: WINDOW_JOB_LOCKS,
    advancesBoardRevision: false,
    invalidates: [],
    checks: [],
    notifies: [],
  },
  // B5: one autocommit INSERT ... ON CONFLICT of the receipt row.
  'operation.reconcile': UNLOCKED,
  // B8: one autocommit UPDATE of the caller's own notification; it takes no lock of the hierarchy.
  // It signals the caller's badge the first time it sets `readAt` (B9.2).
  'notification.read': { ...UNLOCKED, invalidates: ['notifications'] },
} as const satisfies Record<string, CardPath>;

/** Every command and job path with code, B2 to B8. */
export const PATHS = { ...GOVERNANCE_AND_ACCOUNT_PATHS, ...CARD_PATHS } as const satisfies Record<
  string,
  CardPath
>;
export type PathKey = keyof typeof PATHS;
