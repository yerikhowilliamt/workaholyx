import { Injectable } from '@nestjs/common';
import type {
  CardStatus,
  CreateWorkspaceRequest,
  CurrentMembershipStatus,
  PageQuery,
  Role,
  StatusLabels,
  Workspace,
  WorkspaceDetail,
  WorkspaceStatus,
} from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { Prisma } from '../../generated/prisma/client';
import {
  clockAfterLocks,
  findWorkspace,
  type PolicyDb,
  requireOrganizationMember,
  requireOrganizationOwner,
  requireWorkspaceMember,
} from '../organizations/access';
import { type Page, toPage } from '../organizations/organizations.service';

// Workspaces (PRD FR-06, FR-10, FR-11). Each write logs one line with a fixed event, an outcome
// code and IDs: never a name, a description or a label.

/** The labels a new workspace starts with: FR-16's canonical names, in workflow order. */
const SEEDED_LABELS: Readonly<Record<CardStatus, string>> = {
  TO_DO: 'To Do',
  IN_PROGRESS: 'In Progress',
  AWAITING_REVIEW: 'Awaiting Review',
  IN_REVIEW: 'In Review',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};

interface WorkspaceRow {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly description: string | null;
  readonly status: WorkspaceStatus;
  readonly activatedAt: Date | null;
  readonly reviewRequired: boolean;
  readonly reviewPolicyLocked: boolean;
  readonly timezone: string;
  readonly role: Role | null;
  readonly membershipStatus: CurrentMembershipStatus | null;
  readonly reviewerEligible: boolean | null;
  readonly labels: StatusLabels;
}

/**
 * The workspaces matching `filter`, in ID order, each with the caller's current workspace
 * episode or nulls, and its labels.
 */
function workspaceRows(
  db: PolicyDb,
  userId: string,
  filter: Prisma.Sql,
  limit: number,
): Promise<WorkspaceRow[]> {
  return db.$queryRaw<WorkspaceRow[]>`
    SELECT w.id, w.organization_id AS "organizationId", w.name, w.description,
           w.status::text AS status, w.activated_at AS "activatedAt",
           w.review_required AS "reviewRequired",
           w.first_card_created_at IS NOT NULL AS "reviewPolicyLocked", w.timezone,
           m.role::text AS role, m.status::text AS "membershipStatus",
           m.reviewer_eligible AS "reviewerEligible",
           (SELECT jsonb_object_agg(l.status::text, l.display_name)
              FROM workspace_status_labels l WHERE l.workspace_id = w.id) AS labels
      FROM workspaces w
      LEFT JOIN workspace_memberships m
        ON m.workspace_id = w.id AND m.user_id = ${userId}::uuid AND m.status <> 'ENDED'
     WHERE ${filter}
     ORDER BY w.id
     LIMIT ${limit}`;
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    description: row.description,
    status: row.status,
    activatedAt: row.activatedAt?.toISOString() ?? null,
    reviewRequired: row.reviewRequired,
    reviewPolicyLocked: row.reviewPolicyLocked,
    timezone: row.timezone,
    membership:
      row.role === null || row.membershipStatus === null || row.reviewerEligible === null
        ? null
        : { role: row.role, status: row.membershipStatus, reviewerEligible: row.reviewerEligible },
  };
}

function toWorkspaceDetail(row: WorkspaceRow): WorkspaceDetail {
  return { ...toWorkspace(row), labels: row.labels };
}

@Injectable()
export class WorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: ApiLogger,
  ) {}

  /**
   * Creates a PENDING_ACTIVATION workspace with review disabled and its six labels, for an active
   * Organization Owner (FR-06). The creator gets no workspace episode: the workspace activates
   * when its first owner accepts an invitation. The organization row is taken FOR SHARE and the
   * caller's authority read under it, so a governance change that removes or deactivates the
   * caller commits first and refuses this creation, or waits for it (System Design §4.8.3).
   */
  async create(
    userId: string,
    organizationId: string,
    input: CreateWorkspaceRequest,
  ): Promise<WorkspaceDetail> {
    const workspaceId = uuidv7();
    let row: WorkspaceRow;
    try {
      row = await runInTransaction(
        this.prisma,
        async ({ tx, lockRows }) => {
          await lockRows('organization', 'organizations', [organizationId], 'SHARE');
          await requireOrganizationOwner(tx, organizationId, userId);
          const at = await clockAfterLocks(tx);
          await tx.$executeRaw`
            INSERT INTO workspaces (id, organization_id, name, description, status,
                                    review_required, timezone, created_by_user_id, created_at,
                                    updated_at)
            VALUES (${workspaceId}::uuid, ${organizationId}::uuid, ${input.name},
                    ${input.description ?? null}, 'PENDING_ACTIVATION', false,
                    ${input.timezone ?? 'UTC'}, ${userId}::uuid, ${at}, ${at})`;
          const labels = Object.entries(SEEDED_LABELS).map(
            ([status, name]) =>
              Prisma.sql`(${workspaceId}::uuid, ${status}::card_status, ${name}, ${at})`,
          );
          await tx.$executeRaw`
            INSERT INTO workspace_status_labels (workspace_id, status, display_name, created_at)
            VALUES ${Prisma.join(labels)}`;
          const [created] = await workspaceRows(
            tx,
            userId,
            Prisma.sql`w.id = ${workspaceId}::uuid`,
            1,
          );
          if (created === undefined) throw new Error('The created workspace was not read back.');
          return created;
        },
        { label: 'workspace.create' },
      );
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.log('warn', error.code, userId, organizationId);
      }
      throw error;
    }
    this.log('info', 'OK', userId, organizationId, workspaceId);
    return toWorkspaceDetail(row);
  }

  /**
   * A page of the organization's workspaces the caller may see (FR-10): every one, pending ones
   * included, for an active Organization Owner; for another active member, those where the
   * caller holds a current episode, DEACTIVATED ones included. Takes no lock.
   */
  async list(userId: string, organizationId: string, query: PageQuery): Promise<Page<Workspace>> {
    const episode = await requireOrganizationMember(this.prisma, organizationId, userId);
    const inOrganization = Prisma.sql`w.organization_id = ${organizationId}::uuid`;
    let after = Prisma.sql`TRUE`;
    if (query.cursor !== undefined) {
      // Any workspace of the organization is a cursor, so paging goes on when the caller's
      // episode in the cursor's workspace ends between two pages.
      const found = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM workspaces w WHERE w.id = ${query.cursor}::uuid AND ${inOrganization}`;
      if (found.length === 0) {
        throw new RequestValidationException([
          { code: 'VALIDATION_ERROR', field: 'query.cursor', message: 'Unknown cursor' },
        ]);
      }
      after = Prisma.sql`w.id > ${query.cursor}::uuid`;
    }
    const visible = episode.role === 'OWNER' ? Prisma.sql`TRUE` : Prisma.sql`m.id IS NOT NULL`;
    const rows = await workspaceRows(
      this.prisma,
      userId,
      Prisma.sql`${inOrganization} AND ${visible} AND ${after}`,
      query.limit + 1,
    );
    return toPage(rows, query.limit, (row) => row.id, toWorkspace);
  }

  /**
   * The workspace with its labels and the caller's episode, for an effective member or an active
   * Organization Owner (FR-10). A pending workspace has no episodes yet, so only an Organization
   * Owner reads it (AC-04). Takes no lock.
   */
  async read(userId: string, workspaceId: string): Promise<WorkspaceDetail> {
    const workspace = await findWorkspace(this.prisma, workspaceId);
    if (workspace === null) throw new ApiException('NOT_FOUND');
    await requireWorkspaceMember(this.prisma, workspace, userId);
    const [row] = await workspaceRows(
      this.prisma,
      userId,
      Prisma.sql`w.id = ${workspaceId}::uuid`,
      1,
    );
    if (row === undefined) throw new ApiException('NOT_FOUND');
    return toWorkspaceDetail(row);
  }

  private log(
    level: 'info' | 'warn',
    outcome: string,
    userId: string,
    organizationId: string,
    workspaceId?: string,
  ): void {
    const ids = workspaceId === undefined ? {} : { workspaceId };
    this.logger.write(
      level,
      { event: 'workspace.create', outcome, userId, organizationId, ...ids },
      'Workspace action',
    );
  }
}
