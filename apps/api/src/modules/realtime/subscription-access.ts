import type { RealtimeScope } from '@workaholyx/contracts';
import { ApiException } from '../../common/http/exception.filter';
import {
  findWorkspace,
  type PolicyDb,
  requireOrganizationMember,
  requireWorkspaceMember,
  type WorkspaceRef,
} from '../organizations/access';

/**
 * Who may subscribe to what: exactly who the scope's read route answers 200, with
 * the same code otherwise. Each scope calls the lookup and the rule function of its route, so
 * the two cannot drift apart; the parity test compares them for every caller state.
 *
 * The lookups are separate statements, not a snapshot: a membership that ends between them is
 * caught by the revocation that follows the change and by the periodic check, not here.
 */
export async function requireSubscribable(
  db: PolicyDb,
  scope: RealtimeScope,
  id: string,
  userId: string,
): Promise<void> {
  if (scope === 'organization') {
    await requireOrganizationMember(db, id, userId);
    return;
  }
  const workspace = await workspaceOf(db, scope, id);
  if (workspace === null) throw new ApiException('NOT_FOUND');
  await requireWorkspaceMember(db, workspace, userId);
}

/** The workspace the scope's row belongs to, or null when the row does not exist. */
async function workspaceOf(
  db: PolicyDb,
  scope: Exclude<RealtimeScope, 'organization'>,
  id: string,
): Promise<WorkspaceRef | null> {
  if (scope === 'workspace') return findWorkspace(db, id);
  const rows =
    scope === 'board'
      ? await db.$queryRaw<WorkspaceRef[]>`
          SELECT w.id, w.organization_id AS "organizationId", w.name, w.status::text AS status
            FROM boards b JOIN workspaces w ON w.id = b.workspace_id WHERE b.id = ${id}::uuid`
      : await db.$queryRaw<WorkspaceRef[]>`
          SELECT w.id, w.organization_id AS "organizationId", w.name, w.status::text AS status
            FROM cards c JOIN workspaces w ON w.id = c.workspace_id WHERE c.id = ${id}::uuid`;
  return rows[0] ?? null;
}
