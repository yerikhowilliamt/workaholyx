import { Injectable } from '@nestjs/common';
import type {
  CreateOrganizationRequest,
  CurrentMembershipStatus,
  Organization,
  OrganizationMember,
  PageQuery,
  Role,
  UpdateOrganizationRequest,
} from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import { cursorPage } from '../../common/http/envelope.interceptor';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { Prisma } from '../../generated/prisma/client';
import { RealtimePublisher, scopeSignal } from '../realtime/realtime-publisher';
import {
  clockAfterLocks,
  type PolicyDb,
  requireOrganizationMember,
  requireOrganizationOwner,
} from './access';

// Organizations (PRD FR-03, FR-41). Each write logs one line with a fixed event, an outcome code
// and IDs: never a name, a description or an email address.

type OrganizationEvent = 'organization.create' | 'organization.update';

interface OrganizationRow {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly membershipId: string;
  readonly role: Role;
  readonly status: CurrentMembershipStatus;
  readonly joinedAt: Date;
  readonly deactivatedAt: Date | null;
}

interface MemberRow {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly role: Role;
  readonly status: CurrentMembershipStatus;
  readonly joinedAt: Date;
  readonly deactivatedAt: Date | null;
}

export type Page<T> = ReturnType<typeof cursorPage<T>>;

/**
 * The organizations in which `userId` has a current episode, with that episode, matching
 * `filter`, in list order (the episode's join time, then its ID).
 */
function organizationRows(
  db: PolicyDb,
  userId: string,
  filter: Prisma.Sql,
  limit: number,
): Promise<OrganizationRow[]> {
  return db.$queryRaw<OrganizationRow[]>`
    SELECT o.id, o.name, o.description, o.created_at AS "createdAt", o.updated_at AS "updatedAt",
           m.id AS "membershipId", m.role::text AS role, m.status::text AS status,
           m.joined_at AS "joinedAt", m.deactivated_at AS "deactivatedAt"
      FROM organization_memberships m
      JOIN organizations o ON o.id = m.organization_id
     WHERE m.user_id = ${userId}::uuid AND m.status <> 'ENDED' AND ${filter}
     ORDER BY m.joined_at, m.id
     LIMIT ${limit}`;
}

function toOrganization(row: OrganizationRow): Organization {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    membership: {
      id: row.membershipId,
      role: row.role,
      status: row.status,
      joinedAt: row.joinedAt.toISOString(),
      deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
    },
  };
}

function toMember(row: MemberRow): OrganizationMember {
  return {
    ...row,
    joinedAt: row.joinedAt.toISOString(),
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
  };
}

/** A paged list: its table, the table's alias in the list's query, and the time that orders it. */
export interface CursorList {
  readonly table: 'organization_memberships' | 'workspace_memberships' | 'invitations';
  readonly alias: 'm' | 'i';
  readonly time: 'joined_at' | 'created_at';
}

const MEMBERSHIPS: CursorList = {
  table: 'organization_memberships',
  alias: 'm',
  time: 'joined_at',
};

/**
 * The keyset condition of a page: rows after the cursor's row, ordered by `list.time` then ID.
 * The cursor is a row ID and its position is read in the database, so the microseconds of the
 * time, which a JavaScript Date drops, still decide the order. A cursor outside `scope` (written
 * with the list's alias) is a 400.
 */
export async function afterCursor(
  db: PolicyDb,
  list: CursorList,
  cursor: string | undefined,
  scope: Prisma.Sql,
): Promise<Prisma.Sql> {
  if (cursor === undefined) return Prisma.sql`TRUE`;
  // Identifiers from the closed CursorList type, never from a request.
  const [table, alias, time] = [list.table, list.alias, list.time].map((name) => Prisma.raw(name));
  const found = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM ${table} ${alias} WHERE ${alias}.id = ${cursor}::uuid AND ${scope}`;
  if (found.length === 0) {
    throw new RequestValidationException([
      { code: 'VALIDATION_ERROR', field: 'query.cursor', message: 'Unknown cursor' },
    ]);
  }
  return Prisma.sql`(${alias}.${time}, ${alias}.id) > (
    SELECT ${time}, id FROM ${table} WHERE id = ${cursor}::uuid)`;
}

/** One row more than the limit is read; it only says whether another page exists. */
export function toPage<R, T>(
  rows: R[],
  limit: number,
  cursorOf: (row: R) => string,
  map: (row: R) => T,
): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const hasMore = rows.length > limit && last !== undefined;
  return cursorPage(items.map(map), {
    nextCursor: hasMore ? cursorOf(last) : null,
    hasMore,
    limit,
  });
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: ApiLogger,
    private readonly publisher: RealtimePublisher,
  ) {}

  /**
   * Creates the organization, the creator's OWNER episode (no invitation) and its JOINED event in
   * one transaction (FR-03). A new row needs no lock.
   */
  async create(userId: string, input: CreateOrganizationRequest): Promise<Organization> {
    const organizationId = uuidv7();
    const membershipId = uuidv7();
    const row = await runInTransaction(
      this.prisma,
      async ({ tx }) => {
        await tx.$executeRaw`
          INSERT INTO organizations (id, name, description, created_by_user_id, updated_at)
          VALUES (${organizationId}::uuid, ${input.name}, ${input.description ?? null},
                  ${userId}::uuid, now())`;
        await tx.$executeRaw`
          INSERT INTO organization_memberships (id, organization_id, user_id, role, status, joined_at)
          VALUES (${membershipId}::uuid, ${organizationId}::uuid, ${userId}::uuid, 'OWNER', 'ACTIVE',
                  now())`;
        await tx.$executeRaw`
          INSERT INTO membership_events (id, organization_membership_id, actor_user_id, event_type,
                                         occurred_at)
          VALUES (${uuidv7()}::uuid, ${membershipId}::uuid, ${userId}::uuid, 'JOINED', now())`;
        const [created] = await organizationRows(
          tx,
          userId,
          Prisma.sql`o.id = ${organizationId}::uuid`,
          1,
        );
        if (created === undefined) throw new Error('The created organization was not read back.');
        return created;
      },
      { label: 'organization.create' },
    );
    this.log('info', 'organization.create', 'OK', userId, organizationId);
    return toOrganization(row);
  }

  /** A page of the caller's organizations with a current episode, DEACTIVATED ones included. */
  async listMine(userId: string, query: PageQuery): Promise<Page<Organization>> {
    const after = await afterCursor(
      this.prisma,
      MEMBERSHIPS,
      query.cursor,
      Prisma.sql`m.user_id = ${userId}::uuid`,
    );
    const rows = await organizationRows(this.prisma, userId, after, query.limit + 1);
    return toPage(rows, query.limit, (row) => row.membershipId, toOrganization);
  }

  /** The organization with the caller's episode, for an active member. Takes no lock. */
  async read(userId: string, organizationId: string): Promise<Organization> {
    await requireOrganizationMember(this.prisma, organizationId, userId);
    const [row] = await organizationRows(
      this.prisma,
      userId,
      Prisma.sql`o.id = ${organizationId}::uuid`,
      1,
    );
    // The episode ended between the two reads: answer as if it had ended before.
    if (row === undefined) throw new ApiException('NOT_FOUND');
    return toOrganization(row);
  }

  /**
   * Updates the name or the description (FR-41) under the organization row FOR UPDATE, with the
   * caller's authority read under that lock, so a concurrent deactivation either commits first
   * and refuses this update or waits for it (System Design §4.8.3, organization metadata).
   */
  async update(
    userId: string,
    organizationId: string,
    input: UpdateOrganizationRequest,
  ): Promise<Organization> {
    const changes: Prisma.Sql[] = [];
    if (input.name !== undefined) changes.push(Prisma.sql`name = ${input.name}`);
    if (input.description !== undefined) {
      changes.push(Prisma.sql`description = ${input.description}`);
    }
    let row: OrganizationRow;
    try {
      row = await runInTransaction(
        this.prisma,
        async ({ tx, lockRows, afterCommit }) => {
          await lockRows('organization', 'organizations', [organizationId], 'UPDATE');
          await requireOrganizationOwner(tx, organizationId, userId);
          const at = await clockAfterLocks(tx);
          await tx.$executeRaw`
            UPDATE organizations SET ${Prisma.join(changes)}, updated_at = ${at}
             WHERE id = ${organizationId}::uuid`;
          const [updated] = await organizationRows(
            tx,
            userId,
            Prisma.sql`o.id = ${organizationId}::uuid`,
            1,
          );
          if (updated === undefined) throw new Error('The updated organization was not read back.');
          afterCommit(() => {
            this.publisher.publish([scopeSignal('organization', organizationId)]);
          });
          return updated;
        },
        { label: 'organization.update' },
      );
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.log('warn', 'organization.update', error.code, userId, organizationId);
      }
      throw error;
    }
    this.log('info', 'organization.update', 'OK', userId, organizationId);
    return toOrganization(row);
  }

  /** A page of the organization's current episodes, for an active OWNER. Takes no lock. */
  async listMembers(
    userId: string,
    organizationId: string,
    query: PageQuery,
  ): Promise<Page<OrganizationMember>> {
    await requireOrganizationOwner(this.prisma, organizationId, userId);
    const after = await afterCursor(
      this.prisma,
      MEMBERSHIPS,
      query.cursor,
      Prisma.sql`m.organization_id = ${organizationId}::uuid`,
    );
    const rows = await this.prisma.$queryRaw<MemberRow[]>`
      SELECT m.id, m.user_id AS "userId", u.name, u.email::text AS email, m.role::text AS role,
             m.status::text AS status, m.joined_at AS "joinedAt",
             m.deactivated_at AS "deactivatedAt"
        FROM organization_memberships m
        JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = ${organizationId}::uuid AND m.status <> 'ENDED' AND ${after}
       ORDER BY m.joined_at, m.id
       LIMIT ${query.limit + 1}`;
    return toPage(rows, query.limit, (row) => row.id, toMember);
  }

  private log(
    level: 'info' | 'warn',
    event: OrganizationEvent,
    outcome: string,
    userId: string,
    organizationId: string,
  ): void {
    this.logger.write(level, { event, outcome, userId, organizationId }, 'Organization action');
  }
}
