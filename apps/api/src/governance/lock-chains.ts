// The governance lock chains of System Design §4.8.3 (B1.15), over the B0.7
// transaction helper. Each chain is declared as data, one step per hierarchy
// level, and the helpers run exactly their declaration through tx.lockRows,
// so the declaration the path table reads (README §4 rule 6, from B2) is the
// behavior. The order rules stay in runInTransaction: top-down levels, IDs
// sorted within a level, no SHARE → UPDATE upgrade, each level tied to its
// table (TD-001); a chain here only chooses the rows and modes.
//
// The organization row is the organization access guard (System Design §4.2,
// ADR-0002): protected writes take it FOR SHARE, governance changes FOR
// UPDATE, so a governance change waits for in-flight protected writes in that
// organization to commit, and new ones wait for it. No path takes a higher
// level after a lower one, so a deadlock is a bug, not a retry case.
//
// B2 extends GOVERNANCE_LOCK_CHAINS with its board and card chains, which
// start with PROTECTED_WRITE_GUARD's step, and runs them with acquireLockChain.
import {
  assertLockIds,
  LEVEL_TABLES,
  type LockLevel,
  type LockMode,
  type Transaction,
} from '../database/transaction.js';

/**
 * Which rows of its table a step locks:
 * - `one`: exactly one ID;
 * - `one when scoped`: zero or one ID (a workspace-scoped invitation);
 * - `every affected`: any number of IDs, locked in ascending ID order.
 * A step given no ID takes no lock and is skipped.
 */
export type LockRowSet = 'one' | 'one when scoped' | 'every affected';

export interface LockStep {
  readonly level: LockLevel;
  readonly table: string;
  readonly mode: LockMode;
  readonly rows: LockRowSet;
}

export interface LockChain {
  /** Stable identifier, for the path table and error messages. */
  readonly name: string;
  /** The System Design §4.8.3 rows (Path column) this chain implements. */
  readonly matrixRows: readonly string[];
  /** Top-down, one step per level. */
  readonly steps: readonly LockStep[];
}

/** The organization access guard in shared mode: every protected write. */
export const ORGANIZATION_SHARED: LockStep = {
  level: 'organization',
  table: LEVEL_TABLES.organization,
  mode: 'share',
  rows: 'one',
};

/** The organization access guard in exclusive mode: every governance change. */
export const ORGANIZATION_EXCLUSIVE: LockStep = {
  level: 'organization',
  table: LEVEL_TABLES.organization,
  mode: 'update',
  rows: 'one',
};

/**
 * The shared guard every protected write takes first (System Design §4.2).
 * In B1 it has no caller of its own; B2's board and card chains begin with
 * its step and continue with the workspace, board and card rows.
 */
export const PROTECTED_WRITE_GUARD: LockChain = {
  name: 'protected-write-guard',
  matrixRows: ['Organization row FOR SHARE: the shared access guard of every protected write'],
  steps: [ORGANIZATION_SHARED],
};

/**
 * §4.8.3 "Membership removal, deactivation, departure, reactivation,
 * organization cascade": organization FOR UPDATE, then every affected
 * workspace FOR UPDATE sorted by ID; membership rows follow at the entity level.
 */
export const MEMBERSHIP_CASCADE_CHAIN: LockChain = {
  name: 'membership-cascade',
  matrixRows: ['Membership removal, deactivation, departure, reactivation, organization cascade'],
  steps: [
    ORGANIZATION_EXCLUSIVE,
    { level: 'workspace', table: LEVEL_TABLES.workspace, mode: 'update', rows: 'every affected' },
  ],
};

/**
 * §4.8.3 "Invitation create, cancel, resend, accept": organization FOR UPDATE,
 * then the workspace FOR UPDATE when the invitation is workspace-scoped; the
 * invitation row follows at the entity level.
 */
export const INVITATION_CHAIN: LockChain = {
  name: 'invitation',
  matrixRows: ['Invitation create, cancel, resend, accept'],
  steps: [
    ORGANIZATION_EXCLUSIVE,
    { level: 'workspace', table: LEVEL_TABLES.workspace, mode: 'update', rows: 'one when scoped' },
  ],
};

/**
 * §4.8.3 "Reviewer eligibility change" and "Review policy, timezone, labels,
 * workspace metadata": organization FOR SHARE, workspace FOR UPDATE; the
 * membership row (reviewer eligibility) follows at the entity level.
 */
export const WORKSPACE_SETTINGS_CHAIN: LockChain = {
  name: 'workspace-settings',
  matrixRows: [
    'Reviewer eligibility change',
    'Review policy, timezone, labels, workspace metadata',
  ],
  steps: [
    ORGANIZATION_SHARED,
    { level: 'workspace', table: LEVEL_TABLES.workspace, mode: 'update', rows: 'one' },
  ],
};

/** Every chain B1 declares; the B2 path table spreads this list into its own. */
export const GOVERNANCE_LOCK_CHAINS: readonly LockChain[] = [
  PROTECTED_WRITE_GUARD,
  MEMBERSHIP_CASCADE_CHAIN,
  INVITATION_CHAIN,
  WORKSPACE_SETTINGS_CHAIN,
];

/** A chain was given IDs that do not fit its declaration (a programming error). */
export class LockChainUsageError extends Error {
  override readonly name = 'LockChainUsageError';
}

/**
 * Runs `chain` in `tx`: for each step, locks the rows whose IDs are at the same
 * position in `ids`, in the step's mode. Returns the IDs found per step (a
 * missing row is simply absent). A step given no ID is skipped.
 */
export async function acquireLockChain(
  tx: Transaction,
  chain: LockChain,
  ids: readonly (readonly string[])[],
): Promise<string[][]> {
  checkChainIds(chain, ids);
  const found: string[][] = [];
  for (const [index, step] of chain.steps.entries()) {
    found.push(await lockStep(tx, step, ids[index] ?? []));
  }
  return found;
}

/** Throws a LockChainUsageError when `ids` do not fit `chain`; locks nothing. */
function checkChainIds(chain: LockChain, ids: readonly (readonly string[])[]): void {
  if (ids.length !== chain.steps.length) {
    throw new LockChainUsageError(
      `Lock chain ${chain.name} has ${String(chain.steps.length)} steps; ` +
        `IDs were given for ${String(ids.length)}`,
    );
  }
  for (const [index, step] of chain.steps.entries()) {
    const count = ids[index]?.length ?? 0;
    const allowed =
      step.rows === 'one' ? count === 1 : step.rows === 'one when scoped' ? count <= 1 : true;
    if (!allowed) {
      throw new LockChainUsageError(
        `Lock chain ${chain.name}, ${step.level} step locks ${step.rows} row(s); ` +
          `${String(count)} IDs were given`,
      );
    }
  }
}

/** Locks `ids` as `step` declares; no ID takes no lock. */
function lockStep(tx: Transaction, step: LockStep, ids: readonly string[]): Promise<string[]> {
  return ids.length === 0
    ? Promise.resolve([])
    : tx.lockRows(step.level, step.table, ids, step.mode);
}

/** What a governance chain locked. */
export interface LockedScope {
  /** Whether the organization row exists (it is locked when it does). */
  readonly organizationFound: boolean;
  /**
   * The requested workspaces that exist and belong to the organization,
   * ascending; only these are locked. A missing workspace, or one of another
   * organization, is absent and not locked: the caller rejects the request
   * (System Design §4.2, no cross-tenant IDs). Workspaces never change
   * organization, so the check is stable. None when the organization is missing.
   */
  readonly workspaceIds: readonly string[];
}

async function lockScope(
  tx: Transaction,
  chain: LockChain,
  organizationId: string,
  workspaceIds: readonly string[],
): Promise<LockedScope> {
  checkChainIds(chain, [[organizationId], workspaceIds]);
  // The workspace IDs reach SQL in the read below, before lockRows checks them.
  assertLockIds([organizationId, ...workspaceIds]);
  const [organizationStep, workspaceStep] = chain.steps;
  if (organizationStep === undefined || workspaceStep === undefined) {
    throw new LockChainUsageError(
      `Lock chain ${chain.name} is not an organization-workspace chain`,
    );
  }
  const organization = await lockStep(tx, organizationStep, [organizationId]);
  if (organization.length === 0 || workspaceIds.length === 0) {
    return { organizationFound: organization.length === 1, workspaceIds: [] };
  }
  // Only the workspaces of this organization are locked: a row of another
  // organization is never put under this chain, which would hold it without
  // its own organization guard (System Design §4.8.3, top-down per hierarchy).
  // The read takes no lock; a workspace never changes organization.
  const inOrganization = await tx.db.workspace.findMany({
    where: { id: { in: [...workspaceIds] }, organizationId },
    select: { id: true },
  });
  const owned = new Set(inOrganization.map((workspace) => workspace.id));
  const workspaces = await lockStep(
    tx,
    workspaceStep,
    workspaceIds.filter((id) => owned.has(id.toLowerCase())),
  );
  return { organizationFound: true, workspaceIds: workspaces };
}

/**
 * PROTECTED_WRITE_GUARD: the organization row FOR SHARE. Returns whether the
 * organization exists. A transaction takes it before any workspace, board or
 * card row (B2).
 */
export async function lockProtectedWrite(
  tx: Transaction,
  organizationId: string,
): Promise<boolean> {
  const [organization = []] = await acquireLockChain(tx, PROTECTED_WRITE_GUARD, [[organizationId]]);
  return organization.length === 1;
}

/**
 * MEMBERSHIP_CASCADE_CHAIN: the organization FOR UPDATE, then every affected
 * workspace FOR UPDATE in ascending ID order (the order of `workspaceIds` does
 * not matter). Pass every workspace the command may change; none for an
 * organization-only change.
 */
export function lockMembershipCascade(
  tx: Transaction,
  organizationId: string,
  workspaceIds: readonly string[],
): Promise<LockedScope> {
  return lockScope(tx, MEMBERSHIP_CASCADE_CHAIN, organizationId, workspaceIds);
}

/**
 * INVITATION_CHAIN: the organization FOR UPDATE, then the workspace FOR UPDATE
 * when the invitation is workspace-scoped (`workspaceId` not null).
 */
export function lockInvitationScope(
  tx: Transaction,
  organizationId: string,
  workspaceId: string | null,
): Promise<LockedScope> {
  return lockScope(tx, INVITATION_CHAIN, organizationId, workspaceId === null ? [] : [workspaceId]);
}

/**
 * WORKSPACE_SETTINGS_CHAIN: the organization FOR SHARE, then the workspace
 * FOR UPDATE. For reviewer eligibility and for review policy, timezone,
 * labels and workspace metadata.
 */
export function lockWorkspaceSettings(
  tx: Transaction,
  organizationId: string,
  workspaceId: string,
): Promise<LockedScope> {
  return lockScope(tx, WORKSPACE_SETTINGS_CHAIN, organizationId, [workspaceId]);
}
