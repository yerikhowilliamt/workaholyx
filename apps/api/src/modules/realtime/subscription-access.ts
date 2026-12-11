import { Injectable } from '@nestjs/common';
import {
  type ErrorCode,
  type RealtimeScope,
  realtimeScopeSchema,
  type SubscriptionRevoked,
} from '@workaholyx/contracts';
import type { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import {
  findWorkspace,
  type PolicyDb,
  requireOrganizationMember,
  requireWorkspaceMember,
  type WorkspaceRef,
} from '../organizations/access';
import type { SocketData } from './socket-handshake';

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

/**
 * One number per account, raised by every revocation (System Design §8.2). A subscribe reads it
 * before it checks access and again after it joined the room: when it moved, a revocation ran in
 * between and the room is checked again, so a join that raced a removal cannot outlive it.
 */
@Injectable()
export class RevocationCounter {
  private readonly counts = new Map<string, number>();

  get(userId: string): number {
    return this.counts.get(userId) ?? 0;
  }

  bump(userId: string): void {
    this.counts.set(userId, this.get(userId) + 1);
  }

  /**
   * Drops the entries of accounts with no socket here. A subscribe that read an old value finds a
   * different one and checks again, which is harmless.
   */
  prune(connected: ReadonlySet<string>): void {
    for (const userId of this.counts.keys()) {
      if (!connected.has(userId)) this.counts.delete(userId);
    }
  }
}

/** The scope and ID a room name stands for; null for the socket's own rooms. */
function subscriptionOf(room: string): { scope: RealtimeScope; id: string } | null {
  const at = room.indexOf(':');
  const scope = realtimeScopeSchema.safeParse(room.slice(0, at));
  return scope.success ? { scope: scope.data, id: room.slice(at + 1) } : null;
}

/**
 * The code the scope's read route answers the account now, or null when the account may still
 * subscribe. Anything that is not a refusal (a database failure) is thrown: it says nothing about
 * the account's access.
 */
export async function refusalOf(
  prisma: PrismaService,
  scope: RealtimeScope,
  id: string,
  userId: string,
): Promise<ErrorCode | null> {
  try {
    await requireSubscribable(prisma, scope, id, userId);
    return null;
  } catch (error) {
    if (error instanceof ApiException) return error.code;
    throw error;
  }
}

/** What the checks need of a socket: a local `Socket` and the `RemoteSocket` a room lookup returns. */
export interface RoomHolder {
  readonly rooms: ReadonlySet<string>;
  readonly data: unknown;
  leave(room: string): void | Promise<void>;
  emit(event: 'subscription.revoked', payload: SubscriptionRevoked): unknown;
}

/**
 * Checks every room the socket subscribed to again (the rule of `requireSubscribable`) and leaves each one that is
 * refused now, telling the client once with `subscription.revoked`. A failure other than a
 * refusal leaves the remaining rooms as they are and is thrown.
 */
export async function reauthorizeRooms(prisma: PrismaService, socket: RoomHolder): Promise<void> {
  const { userId } = socket.data as SocketData;
  for (const room of [...socket.rooms]) {
    const subscription = subscriptionOf(room);
    if (subscription === null) continue;
    const refusal = await refusalOf(prisma, subscription.scope, subscription.id, userId);
    if (refusal === null) continue;
    // A revocation and a periodic pass can wait on the same check; the one that finds the room
    // already left sends nothing, so the client hears of each room once. Nothing awaits between
    // this test and the leave. `socket` is a live socket here, never a snapshot of one.
    if (!socket.rooms.has(room)) continue;
    await socket.leave(room);
    socket.emit('subscription.revoked', subscription);
  }
}
