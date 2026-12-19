import type { TransactionContext } from '../../common/database/transaction';
import { Prisma } from '../../generated/prisma/client';
import { releaseHandlers, type ReleaseReason } from '../disputes/handler-release';
import { HANDLING, type JournalEntry } from './journal-reader';

// Step 2 of the restore reconciliation (System Design §5.4.4): each revocation of the security
// journal is applied again to the restored rows, by the episode ID it names, in the caller's
// transaction. Grants are never journaled, so none is replayed. Fail-closed choices:
//
// - an ended episode gets the reason REMOVED, the strictest for readmission (ERD §2.2), because an
//   entry does not say whether the person was removed or left;
// - ending an organization episode ends the person's current workspace episodes in it as
//   ORGANIZATION_ENDED, as the command does, so a cascade entry that was never written (the journal
//   is written after COMMIT, without a retry) still ends its episode; organization entries are
//   applied before workspace entries, so the reason does not depend on the listing order;
// - no membership event is written: no actor exists, and the episode's own columns hold the state.
//
// An episode already in the target state is left as it is, so a second run changes nothing. Locks
// are taken top down, all IDs of a level in one request, before any write (§4.8.3); the tool runs
// with the API and the worker stopped, so they only guard against an operator mistake.
// If the replay leaves an organization or an active workspace without an effective owner that had
// one before, it throws OwnerStop and the caller's transaction rolls back (§5.4.4 step 2).

/** Organizations and workspaces the replay would leave without an effective owner. */
export class OwnerStop extends Error {
  constructor(
    readonly organizationIds: readonly string[],
    readonly workspaceIds: readonly string[],
  ) {
    super('replay would leave a scope without an owner');
  }
}

export interface ReplayCounts {
  /** Episodes ended, cascaded workspace episodes included. */
  readonly ended: number;
  readonly deactivated: number;
  readonly reviewerRevoked: number;
}

type Membership = JournalEntry & { readonly organizationId: string; readonly membershipId: string };

interface Release {
  readonly organizationId: string;
  readonly workspaceId?: string;
  readonly userId: string;
  readonly reason: ReleaseReason;
  readonly at: Date;
}

const byTime = (a: JournalEntry, b: JournalEntry): number =>
  a.occurredAt.getTime() - b.occurredAt.getTime();

/** The handler release an applied entry asks for: its scope, its person and its time. */
const release = (entry: Membership, reason: ReleaseReason): Release => ({
  organizationId: entry.organizationId,
  workspaceId: entry.workspaceId,
  userId: entry.userId,
  reason,
  at: entry.occurredAt,
});

const ids = (values: readonly (string | undefined)[]): string[] =>
  [...new Set(values.filter((value): value is string => value !== undefined))].sort();

/** Applies the membership revocations among `entries`; the other types are not this step's. */
export async function replayRevocations(
  context: TransactionContext,
  entries: readonly JournalEntry[],
): Promise<ReplayCounts> {
  const { tx, lockRows } = context;
  const revocations = entries
    .filter((entry): entry is Membership => HANDLING[entry.type] === 'replay')
    .sort(byTime);
  if (revocations.length === 0) return { ended: 0, deactivated: 0, reviewerRevoked: 0 };

  const organizationIds = ids(revocations.map((entry) => entry.organizationId));
  const userIds = ids(revocations.map((entry) => entry.userId));
  await lockRows('organization', 'organizations', organizationIds, 'UPDATE');
  // Every current workspace episode of these people in these organizations: the scopes a
  // cascade can end.
  const current = await tx.$queryRaw<{ id: string; workspaceId: string }[]>`
    SELECT id, workspace_id AS "workspaceId" FROM workspace_memberships
     WHERE organization_id = ANY(${organizationIds}::uuid[]) AND user_id = ANY(${userIds}::uuid[])
       AND status <> 'ENDED'`;
  const workspaceIds = ids([
    ...current.map((row) => row.workspaceId),
    ...revocations.map((entry) => entry.workspaceId),
  ]);
  await lockRows('workspace', 'workspaces', workspaceIds, 'UPDATE');
  await lockRows(
    'entity',
    'workspace_memberships',
    ids([
      ...current.map((row) => row.id),
      ...revocations.filter((entry) => entry.workspaceId !== undefined).map((e) => e.membershipId),
    ]),
    'UPDATE',
  );
  const before = await ownerless(tx, organizationIds, workspaceIds);

  let ended = 0;
  let deactivated = 0;
  let reviewerRevoked = 0;
  const releases: Release[] = [];
  const applied = new Set<JournalEntry>();
  const of = (type: JournalEntry['type'], scope: 'organization' | 'workspace') => {
    const chosen = revocations.filter(
      (entry) =>
        entry.type === type && (entry.workspaceId === undefined) === (scope === 'organization'),
    );
    for (const entry of chosen) applied.add(entry);
    return chosen;
  };

  for (const entry of of('MEMBERSHIP_ENDED', 'organization')) {
    const [episode] = await tx.$queryRaw<{ id: string }[]>`
      UPDATE organization_memberships
         SET status = 'ENDED', end_reason = 'REMOVED', ended_at = ${entry.occurredAt}
       WHERE id = ${entry.membershipId}::uuid AND organization_id = ${entry.organizationId}::uuid
         AND user_id = ${entry.userId}::uuid AND status <> 'ENDED'
      RETURNING id`;
    if (episode === undefined) continue;
    const cascaded = await tx.$executeRaw`
      UPDATE workspace_memberships
         SET status = 'ENDED', end_reason = 'ORGANIZATION_ENDED', ended_at = ${entry.occurredAt},
             updated_at = now()
       WHERE organization_membership_id = ${entry.membershipId}::uuid AND status <> 'ENDED'`;
    ended += 1 + cascaded;
    releases.push(release(entry, 'HANDLER_REMOVED'));
  }
  for (const entry of of('MEMBERSHIP_ENDED', 'workspace')) {
    const changed = await tx.$executeRaw`
      UPDATE workspace_memberships
         SET status = 'ENDED', end_reason = 'REMOVED', ended_at = ${entry.occurredAt},
             updated_at = now()
       WHERE id = ${entry.membershipId}::uuid AND workspace_id = ${entry.workspaceId}::uuid
         AND user_id = ${entry.userId}::uuid AND status <> 'ENDED'`;
    if (changed === 0) continue;
    ended += 1;
    releases.push(release(entry, 'HANDLER_REMOVED'));
  }
  for (const entry of of('MEMBERSHIP_DEACTIVATED', 'organization')) {
    const changed = await tx.$executeRaw`
      UPDATE organization_memberships SET status = 'DEACTIVATED', deactivated_at = ${entry.occurredAt}
       WHERE id = ${entry.membershipId}::uuid AND organization_id = ${entry.organizationId}::uuid
         AND user_id = ${entry.userId}::uuid AND status = 'ACTIVE'`;
    if (changed === 0) continue;
    deactivated += 1;
    releases.push(release(entry, 'HANDLER_DEACTIVATED'));
  }
  for (const entry of of('MEMBERSHIP_DEACTIVATED', 'workspace')) {
    const changed = await tx.$executeRaw`
      UPDATE workspace_memberships
         SET status = 'DEACTIVATED', deactivated_at = ${entry.occurredAt}, updated_at = now()
       WHERE id = ${entry.membershipId}::uuid AND workspace_id = ${entry.workspaceId}::uuid
         AND user_id = ${entry.userId}::uuid AND status = 'ACTIVE'`;
    if (changed === 0) continue;
    deactivated += 1;
    releases.push(release(entry, 'HANDLER_DEACTIVATED'));
  }
  for (const entry of of('REVIEWER_REVOKED', 'workspace')) {
    reviewerRevoked += await tx.$executeRaw`
      UPDATE workspace_memberships SET reviewer_eligible = false, updated_at = now()
       WHERE id = ${entry.membershipId}::uuid AND workspace_id = ${entry.workspaceId}::uuid
         AND user_id = ${entry.userId}::uuid AND reviewer_eligible`;
  }

  // An entry marked for replay that no branch above applies would be a revocation skipped in
  // silence; the transaction rolls back and the tool exits 1 instead.
  if (revocations.some((entry) => !applied.has(entry))) {
    throw new Error('A revocation of the journal has no replay branch.');
  }

  if (releases.length > 0) {
    // Every open case these people handle in these organizations, in one request: each release
    // below then asks only for rows already held, which keeps the entity level in ID order.
    const cases = await tx.$queryRaw<{ id: string }[]>`
      SELECT d.id FROM dispute_cases d
        JOIN cards c ON c.id = d.card_id JOIN workspaces w ON w.id = c.workspace_id
       WHERE d.status = 'OPEN' AND d.handler_user_id = ANY(${userIds}::uuid[])
         AND w.organization_id = ANY(${organizationIds}::uuid[])`;
    await lockRows(
      'entity',
      'dispute_cases',
      cases.map((row) => row.id),
      'UPDATE',
    );
    for (const { at, ...release } of releases) {
      await releaseHandlers(context, { ...release, at: Prisma.sql`${at}::timestamptz` });
    }
  }

  const after = await ownerless(tx, organizationIds, workspaceIds);
  const lost = after.filter((scope) => !before.some((held) => held.id === scope.id));
  if (lost.length > 0) {
    throw new OwnerStop(
      lost.filter((scope) => scope.scope === 'organization').map((scope) => scope.id),
      lost.filter((scope) => scope.scope === 'workspace').map((scope) => scope.id),
    );
  }
  return { ended, deactivated, reviewerRevoked };
}

/**
 * The scopes among these without an effective owner, by the rule of the last-owner refusal: an
 * organization without an ACTIVE OWNER episode; an ACTIVE workspace without an ACTIVE OWNER
 * workspace episode whose organization episode is ACTIVE.
 */
function ownerless(
  tx: Prisma.TransactionClient,
  organizationIds: readonly string[],
  workspaceIds: readonly string[],
): Promise<{ scope: 'organization' | 'workspace'; id: string }[]> {
  return tx.$queryRaw`
    SELECT 'organization' AS scope, o.id FROM organizations o
     WHERE o.id = ANY(${organizationIds}::uuid[])
       AND NOT EXISTS (SELECT 1 FROM organization_memberships m
                        WHERE m.organization_id = o.id AND m.status = 'ACTIVE' AND m.role = 'OWNER')
    UNION ALL
    SELECT 'workspace' AS scope, s.id FROM workspaces s
     WHERE s.id = ANY(${workspaceIds}::uuid[]) AND s.status = 'ACTIVE'
       AND NOT EXISTS (SELECT 1 FROM workspace_memberships x
                         JOIN organization_memberships xo ON xo.id = x.organization_membership_id
                        WHERE x.workspace_id = s.id AND x.status = 'ACTIVE' AND x.role = 'OWNER'
                          AND xo.status = 'ACTIVE')
     ORDER BY scope, id`;
}
