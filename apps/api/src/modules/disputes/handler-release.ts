import type { TransactionContext } from '../../common/database/transaction';
import { uuidv7 } from '../../common/ids/uuidv7';
import type { Prisma } from '../../generated/prisma/client';

// Handler release (PRD FR-37, System Design §4.8.3 "Membership removal, ..."). A governance command
// that ends or suspends a person's episode calls it after its own checks and writes, in the same
// transaction, so no moment exists in which a person who left still holds a case. The command
// already holds the organization row FOR UPDATE, which every claim and transfer waits on (they
// take it FOR SHARE), so nobody can hand the case to the person or claim it meanwhile.
//
//   await releaseHandlers(context, { organizationId, userId, reason: 'HANDLER_REMOVED', at });

/** Why a handler was released: the three ways their episode stops being an active owner's (ERD §2.8). */
export type ReleaseReason = 'HANDLER_LEFT' | 'HANDLER_REMOVED' | 'HANDLER_DEACTIVATED';

export interface ReleaseInput {
  readonly organizationId: string;
  /** Only the cases of this workspace's cards; absent for a change of the organization episode. */
  readonly workspaceId?: string;
  readonly userId: string;
  readonly reason: ReleaseReason;
  readonly at: Prisma.Sql;
}

/**
 * Releases every open case the user handles in the scope: the handler is cleared, `caseRevision`
 * advances (a preview made before is stale), and a `RELEASED` event with no actor and the reason is
 * written. A reactivated person is not restored: the case stays unclaimed until an owner claims it.
 * A closed case keeps its last handler.
 */
export async function releaseHandlers(
  { tx, lockRows }: TransactionContext,
  { organizationId, workspaceId, userId, reason, at }: ReleaseInput,
): Promise<void> {
  const cases = await tx.$queryRaw<{ id: string }[]>`
    SELECT d.id FROM dispute_cases d
      JOIN cards c ON c.id = d.card_id
      JOIN workspaces w ON w.id = c.workspace_id
     WHERE d.status = 'OPEN' AND d.handler_user_id = ${userId}::uuid
       AND w.organization_id = ${organizationId}::uuid
       AND (${workspaceId ?? null}::uuid IS NULL OR w.id = ${workspaceId ?? null}::uuid)`;
  if (cases.length === 0) return;
  const ids = await lockRows(
    'entity',
    'dispute_cases',
    cases.map(({ id }) => id),
    'UPDATE',
  );
  const released = await tx.$queryRaw<{ id: string }[]>`
    UPDATE dispute_cases SET handler_user_id = NULL, case_revision = case_revision + 1
     WHERE id = ANY(${ids}::uuid[]) AND handler_user_id = ${userId}::uuid AND status = 'OPEN'
    RETURNING id`;
  for (const { id } of released.sort((a, b) => a.id.localeCompare(b.id))) {
    await tx.$executeRaw`
      INSERT INTO dispute_handler_events (id, case_id, event_type, from_user_id, to_user_id,
                                          actor_user_id, release_reason, occurred_at, created_at)
      VALUES (${uuidv7()}::uuid, ${id}::uuid, 'RELEASED', ${userId}::uuid, NULL, NULL,
              ${reason}::handler_release_reason, ${at}, ${at})`;
  }
}
