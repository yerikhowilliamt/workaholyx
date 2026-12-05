// The per-path table (System Design §4.8.3): every command and job path with its lock chain, top
// down, whether it advances `boardRevision`, what it invalidates for realtime clients, and the
// holds and admission checks it applies. A path's own spec runs it with the lock events captured
// and compares them with its row:
//
//   const locks: PathLock[] = [];
//   useTransactionHooks({
//     beforeLock: ({ label, level, table, mode }) => {
//       if (label === 'card.create') locks.push({ level, table, mode });
//     },
//   });
//   ... run the path ...
//   expect(locks).toEqual(CARD_PATHS['card.create'].locks);
//
// A path that is added or changed gets its row here, with that test.
import type { LockLevel, LockMode } from '../../src/common/database/lock-order';

export interface PathLock {
  readonly level: LockLevel;
  readonly table: string;
  readonly mode: LockMode;
}

export interface CardPath {
  /** The lock requests in order, as runInTransaction's beforeLock hook reports them. */
  readonly locks: readonly PathLock[];
  /** Whether an applied run advances the board's `boardRevision` by one. */
  readonly advancesBoardRevision: boolean;
  /** The scopes whose clients must refetch after COMMIT. */
  readonly invalidates: readonly ('board' | 'card')[];
  /** The holds and admission checks, by the error code each one answers. */
  readonly checks: readonly string[];
}

/** The lock chain of a card write (System Design §4.8.3 "Workflow, metadata, assignment, cancel"). */
const CARD_WRITE_LOCKS = [
  { level: 'organization', table: 'organizations', mode: 'SHARE' },
  { level: 'workspace', table: 'workspaces', mode: 'SHARE' },
  // FOR UPDATE: the positions of both columns and the revision.
  { level: 'board', table: 'boards', mode: 'UPDATE' },
  { level: 'card', table: 'cards', mode: 'UPDATE' },
] as const satisfies readonly PathLock[];

/** A workflow transition (FR-16), held while an assignment is invalid (FR-20). */
const TRANSITION: CardPath = {
  locks: CARD_WRITE_LOCKS,
  advancesBoardRevision: true,
  invalidates: ['board', 'card'],
  checks: [
    'FORBIDDEN',
    'WORKSPACE_NOT_ACTIVE',
    'BOARD_ARCHIVED',
    'ASSIGNMENT_ON_HOLD',
    'STALE_REFRESH',
    'CARD_TRANSITION_NOT_ALLOWED',
  ],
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
    invalidates: ['board'],
    checks: ['FORBIDDEN', 'WORKSPACE_NOT_ACTIVE', 'BOARD_ARCHIVED', 'ASSIGNMENT_INVALID'],
  },
  'card.start': TRANSITION,
  'card.submit': TRANSITION,
  'card.complete': TRANSITION,
  'card.begin-review': TRANSITION,
  'card.request-revision': TRANSITION,
  'card.approve': TRANSITION,
  // FR-32: any Workspace Owner; the hold of an invalid assignment does not stop it (cancellation
  // of a held card is allowed).
  'card.cancel': {
    ...TRANSITION,
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'STALE_REFRESH',
      'CARD_TRANSITION_NOT_ALLOWED',
    ],
  },
  // FR-15. A description-only edit holds the board row FOR UPDATE too and does not advance the
  // revision: the board summary does not show the description.
  'card.edit-metadata': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'ASSIGNMENT_ON_HOLD',
      'STALE_REFRESH',
      'CARD_FIELDS_LOCKED',
      'CARD_UNCHANGED',
    ],
  },
  // FR-20: an owner replaces an assignment on hold; replacement is how a hold ends, so the hold
  // does not stop it.
  'card.replace-assignment': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card'],
    checks: [
      'FORBIDDEN',
      'WORKSPACE_NOT_ACTIVE',
      'BOARD_ARCHIVED',
      'STALE_REFRESH',
      'REPLACEMENT_NOT_ALLOWED',
      'ASSIGNMENT_INVALID',
    ],
  },
  // FR-39: an owner moves a card within its column. The card lock covers every card of that
  // column, in ID order (System Design §4.8.3 "Reorder"). It writes no card change, but the
  // details of the column's cards show their positions. A move changes no status, so the hold of
  // an invalid assignment does not stop it.
  'card.move': {
    locks: CARD_WRITE_LOCKS,
    advancesBoardRevision: true,
    invalidates: ['board', 'card'],
    checks: ['FORBIDDEN', 'WORKSPACE_NOT_ACTIVE', 'BOARD_ARCHIVED', 'ORDER_STALE'],
  },
} as const satisfies Record<string, CardPath>;
