// Lock order rules (ADR-0002, System Design §4.8.3). Every transaction takes row locks top-down,
// organization → workspace → board → card → entity rows, sorted by ID within a level:
//
// - no request may go back up the hierarchy (a level above the deepest one already locked);
// - a level locked FOR SHARE may not be requested FOR UPDATE later (two concurrent upgrades
//   deadlock), even for other rows of that level;
// - a later request on a level and table already locked may only add IDs greater than every ID
//   locked there, so two requests together still lock in ID order. IDs already held may be
//   requested again.
//
// A violation is a bug in the calling path, so it throws before any SQL is sent.

export const LOCK_LEVELS = ['organization', 'workspace', 'board', 'card', 'entity'] as const;
export type LockLevel = (typeof LOCK_LEVELS)[number];

export const LOCK_MODES = ['SHARE', 'UPDATE'] as const;
/** `SHARE` is `FOR SHARE`, `UPDATE` is `FOR UPDATE`. */
export type LockMode = (typeof LOCK_MODES)[number];

export interface LockRequest {
  readonly level: LockLevel;
  readonly table: string;
  readonly ids: readonly string[];
  readonly mode: LockMode;
}

/** A request that passed the rules: IDs deduplicated and sorted ascending. */
export interface AdmittedLock extends LockRequest {
  readonly ids: readonly string[];
}

export class LockOrderError extends Error {
  override readonly name = 'LockOrderError';
}

// A plain lowercase identifier, so it can be quoted into SQL; PostgreSQL's limit is 63 bytes.
const TABLE_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
// Lowercase canonical UUIDs compare as strings in the same order as PostgreSQL's uuid type
// (byte by byte), so sorting here matches ORDER BY id.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function levelIndex(level: LockLevel): number {
  const index = LOCK_LEVELS.indexOf(level);
  if (index < 0) throw new LockOrderError(`Unknown lock level "${level}".`);
  return index;
}

/** Checks that every ID is a lowercase canonical UUID; returns them deduplicated and sorted. */
export function sortLockIds(ids: readonly string[]): string[] {
  for (const id of ids) {
    if (!UUID_PATTERN.test(id)) {
      throw new LockOrderError('Lock IDs must be lowercase canonical UUIDs.');
    }
  }
  return [...new Set(ids)].sort();
}

function validate(request: LockRequest): AdmittedLock {
  levelIndex(request.level);
  if (!LOCK_MODES.includes(request.mode)) {
    throw new LockOrderError(`Unknown lock mode "${request.mode}".`);
  }
  if (!TABLE_PATTERN.test(request.table)) {
    throw new LockOrderError(`Invalid table name for a lock: "${request.table}".`);
  }
  return { ...request, ids: sortLockIds(request.ids) };
}

/** Tracks the locks of one transaction and rejects requests that break the order. */
export class LockOrderTracker {
  private deepestLevel = -1;
  private readonly sharedLevels = new Set<LockLevel>();
  // Per "level:table", the IDs already locked; the last element is the greatest.
  private readonly lockedIds = new Map<string, string[]>();

  /**
   * Checks a request against the rules and records it. Throws LockOrderError, without
   * recording anything, if the request breaks a rule. An empty request is checked but
   * records nothing.
   */
  admit(request: LockRequest): AdmittedLock {
    const admitted = validate(request);
    const index = levelIndex(admitted.level);

    if (index < this.deepestLevel) {
      throw new LockOrderError(
        `Lock order violation: "${admitted.level}" requested after "${String(LOCK_LEVELS[this.deepestLevel])}"; ` +
          'locks go organization → workspace → board → card → entity.',
      );
    }
    if (admitted.mode === 'UPDATE' && this.sharedLevels.has(admitted.level)) {
      throw new LockOrderError(
        `Lock upgrade violation: "${admitted.level}" is already locked FOR SHARE in this ` +
          'transaction and cannot be locked FOR UPDATE.',
      );
    }

    const key = `${admitted.level}:${admitted.table}`;
    const held = this.lockedIds.get(key) ?? [];
    const greatestHeld = held.at(-1);
    const heldSet = new Set(held);
    const fresh = admitted.ids.filter((id) => !heldSet.has(id));
    const smallestFresh = fresh[0];
    if (greatestHeld !== undefined && smallestFresh !== undefined && smallestFresh < greatestHeld) {
      throw new LockOrderError(
        `Lock order violation: "${admitted.table}" (${admitted.level}) already has a greater ID ` +
          'locked in this transaction; IDs within a level are locked in ascending order.',
      );
    }

    if (admitted.ids.length === 0) return admitted;

    this.deepestLevel = index;
    // Rows already held FOR UPDATE stay so; only newly locked rows make the level shared.
    if (admitted.mode === 'SHARE' && fresh.length > 0) this.sharedLevels.add(admitted.level);
    this.lockedIds.set(key, [...held, ...fresh]);
    return admitted;
  }
}
