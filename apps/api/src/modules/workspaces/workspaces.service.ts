import { Injectable } from '@nestjs/common';
import type {
  CardStatus,
  CreateWorkspaceRequest,
  CurrentMembershipStatus,
  PageQuery,
  Role,
  StatusLabels,
  UpdateStatusLabelsRequest,
  UpdateWorkspaceRequest,
  Workspace,
  WorkspaceDetail,
  WorkspaceMember,
  WorkspaceStatus,
} from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction, type TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { SecurityJournal } from '../../common/storage/security-journal';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { Prisma } from '../../generated/prisma/client';
import {
  clockAfterLocks,
  findWorkspace,
  type PolicyDb,
  requireOrganizationMember,
  requireOrganizationOwner,
  requireWorkspaceMember,
  requireWorkspaceOwner,
  type WorkspaceRef,
} from '../organizations/access';
import {
  insertEvent,
  toWorkspaceMember,
  WORKSPACE_MEMBER_COLUMNS,
  WORKSPACE_MEMBER_JOINS,
  type WorkspaceMemberRow,
} from '../organizations/memberships.service';
import { type Page, toPage } from '../organizations/organizations.service';
import { RealtimePublisher, scopeSignal } from '../realtime/realtime-publisher';
import { RealtimeRevocation } from '../realtime/revocation';

// Workspaces (PRD FR-06, FR-10, FR-11, FR-12, FR-38). Each write logs one line with a fixed
// event, an outcome code and IDs: never a name, a description or a label.

type WorkspaceEvent =
  | 'workspace.create'
  | 'workspace.update'
  | 'workspace.labels'
  | 'workspace.reviewer_grant'
  | 'workspace.reviewer_revoke';

/** The IDs a log line carries; filled in as the write learns them. */
interface LogTarget {
  organizationId?: string;
  workspaceId?: string;
  membershipId?: string;
}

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

/** The workspace as `userId` reads it, inside the write's transaction. */
async function readBack(db: PolicyDb, userId: string, workspaceId: string): Promise<WorkspaceRow> {
  const [row] = await workspaceRows(db, userId, Prisma.sql`w.id = ${workspaceId}::uuid`, 1);
  if (row === undefined) throw new Error('The workspace was not read back.');
  return row;
}

/**
 * The lock chain of a Workspace Owner's write on the workspace (System Design §4.8.3): the
 * organization row FOR SHARE, then the workspace row FOR UPDATE; then the caller's authority, read
 * under those locks. 404 NOT_FOUND for an unknown workspace. The first read takes no lock and only
 * learns the organization, which never changes.
 */
async function lockForOwner(
  { tx, lockRows }: TransactionContext,
  workspaceId: string,
  userId: string,
  target: LogTarget,
): Promise<WorkspaceRef> {
  const found = await findWorkspace(tx, workspaceId);
  if (found === null) throw new ApiException('NOT_FOUND');
  target.organizationId = found.organizationId;
  target.workspaceId = found.id;
  await lockRows('organization', 'organizations', [found.organizationId], 'SHARE');
  await lockRows('workspace', 'workspaces', [found.id], 'UPDATE');
  await requireWorkspaceOwner(tx, found, userId);
  return found;
}

/** lockForOwner, then the stored settings, read under the same locks. */
async function lockForSettings(
  context: TransactionContext,
  workspaceId: string,
  userId: string,
  target: LogTarget,
): Promise<WorkspaceRow> {
  const found = await lockForOwner(context, workspaceId, userId, target);
  return readBack(context.tx, userId, found.id);
}

/** The episode `membershipId` with its organization episode's status, as read now. */
async function memberRow(db: PolicyDb, membershipId: string): Promise<WorkspaceMemberRow> {
  const [row] = await db.$queryRaw<WorkspaceMemberRow[]>`
    SELECT ${WORKSPACE_MEMBER_COLUMNS}
      FROM workspace_memberships m ${WORKSPACE_MEMBER_JOINS}
     WHERE m.id = ${membershipId}::uuid`;
  if (row === undefined) throw new Error('The workspace episode was not read.');
  return row;
}

@Injectable()
export class WorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: ApiLogger,
    private readonly publisher: RealtimePublisher,
    private readonly revocation: RealtimeRevocation,
    private readonly journal: SecurityJournal,
  ) {}

  /** After COMMIT: the workspace's own data changed, so its readers refetch it. */
  private signalWorkspace({ afterCommit }: TransactionContext, workspaceId: string): void {
    afterCommit(() => {
      this.publisher.publish([scopeSignal('workspace', workspaceId)]);
    });
  }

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
        async ({ tx, lockRows, afterCommit }) => {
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
          // The organization's workspace list gained a row.
          afterCommit(() => {
            this.publisher.publish([scopeSignal('organization', organizationId)]);
          });
          return created;
        },
        { label: 'workspace.create' },
      );
    } catch (error: unknown) {
      if (error instanceof ApiException) {
        this.log('warn', 'workspace.create', error.code, userId, { organizationId });
      }
      throw error;
    }
    this.log('info', 'workspace.create', 'OK', userId, { organizationId, workspaceId });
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

  /**
   * Changes the workspace's name, description, timezone or review policy, for an effective
   * Workspace Owner (FR-11, FR-38, FR-41). Once the first card exists, a review policy that
   * differs from the stored one is refused with REVIEW_POLICY_LOCKED and nothing is written; the
   * marker is read under the workspace row lock that card creation also takes (System Design
   * §4.8.3), so the two cannot interleave. A timezone change rewrites no deadline: deadlines are
   * instants (FR-38). A request that changes no value writes nothing, `updatedAt` included.
   */
  async update(
    userId: string,
    workspaceId: string,
    input: UpdateWorkspaceRequest,
  ): Promise<WorkspaceDetail> {
    const row = await this.logged(
      'workspace.update',
      userId,
      { workspaceId },
      async (context, target) => {
        const { tx } = context;
        const current = await lockForSettings(context, workspaceId, userId, target);
        if (
          input.reviewRequired !== undefined &&
          current.reviewPolicyLocked &&
          input.reviewRequired !== current.reviewRequired
        ) {
          throw new ApiException('REVIEW_POLICY_LOCKED');
        }
        const name = input.name ?? current.name;
        const description =
          input.description === undefined ? current.description : input.description;
        const timezone = input.timezone ?? current.timezone;
        const reviewRequired = input.reviewRequired ?? current.reviewRequired;
        const at = await clockAfterLocks(tx);
        const changed = await tx.$executeRaw`
        UPDATE workspaces
           SET name = ${name}, description = ${description}, timezone = ${timezone},
               review_required = ${reviewRequired}, updated_at = ${at}
         WHERE id = ${current.id}::uuid
           AND (name, description, timezone, review_required) IS DISTINCT FROM
               (${name}::text, ${description}::text, ${timezone}::text, ${reviewRequired}::boolean)`;
        // A request that changes no value writes nothing and signals nothing.
        if (changed > 0) this.signalWorkspace(context, current.id);
        return readBack(tx, userId, current.id);
      },
    );
    return toWorkspaceDetail(row);
  }

  /**
   * Renames one or more statuses of the workspace, for every board of it, for an effective
   * Workspace Owner (FR-11). Only display names change, never a status's meaning or transitions,
   * so review labels can be renamed while review is disabled. The six names stay distinct,
   * compared trimmed and in lower case (STATUS_LABEL_TAKEN): the stored ones are read under the
   * workspace row lock, so two renames cannot each pass the check against the other's old name.
   */
  async updateLabels(
    userId: string,
    workspaceId: string,
    input: UpdateStatusLabelsRequest,
  ): Promise<StatusLabels> {
    return this.logged('workspace.labels', userId, { workspaceId }, async (context, target) => {
      const { tx } = context;
      const current = await lockForSettings(context, workspaceId, userId, target);
      const labels: StatusLabels = { ...current.labels, ...input.labels };
      const names = Object.values(labels).map((label) => label.trim().toLowerCase());
      if (new Set(names).size !== names.length) throw new ApiException('STATUS_LABEL_TAKEN');
      const values = Object.entries(input.labels).map(
        ([status, label]) => Prisma.sql`(${status}::card_status, ${label})`,
      );
      const changed = await tx.$executeRaw`
        UPDATE workspace_status_labels l SET display_name = v.label
          FROM (VALUES ${Prisma.join(values)}) AS v(status, label)
         WHERE l.workspace_id = ${current.id}::uuid AND l.status = v.status
           AND l.display_name IS DISTINCT FROM v.label`;
      if (changed > 0) this.signalWorkspace(context, current.id);
      return labels;
    });
  }

  /**
   * Makes the current episode `membershipId` of the workspace an eligible reviewer, for an
   * effective Workspace Owner, the owner's own episode included (FR-12). The episode must be
   * ACTIVE at both levels: 409 MEMBERSHIP_DEACTIVATED otherwise, checked before 409
   * MEMBERSHIP_STATE_CONFLICT for one already eligible.
   */
  grantReviewer(
    userId: string,
    workspaceId: string,
    membershipId: string,
  ): Promise<WorkspaceMember> {
    return this.setReviewer('workspace.reviewer_grant', userId, workspaceId, membershipId, true);
  }

  /**
   * Takes reviewer eligibility from the current episode `membershipId`, for an effective
   * Workspace Owner. Allowed on a DEACTIVATED episode, since it only removes authority, and for
   * the last eligible reviewer of a review-enabled workspace: membership and review policy stay
   * as they are (FR-12, AC-30). 409 MEMBERSHIP_STATE_CONFLICT for one not eligible.
   */
  revokeReviewer(
    userId: string,
    workspaceId: string,
    membershipId: string,
  ): Promise<WorkspaceMember> {
    return this.setReviewer('workspace.reviewer_revoke', userId, workspaceId, membershipId, false);
  }

  /**
   * Locks as System Design §4.8.3 "Reviewer eligibility change": the organization row FOR SHARE,
   * the workspace row FOR UPDATE, then the episode FOR UPDATE. The episode is looked up within
   * this workspace before its lock, so an ID of another workspace answers 404 and locks nothing
   * there; its state is read after the lock.
   */
  private setReviewer(
    event: 'workspace.reviewer_grant' | 'workspace.reviewer_revoke',
    userId: string,
    workspaceId: string,
    membershipId: string,
    eligible: boolean,
  ): Promise<WorkspaceMember> {
    return this.logged(event, userId, { workspaceId, membershipId }, async (context, target) => {
      const { tx, lockRows } = context;
      const workspace = await lockForOwner(context, workspaceId, userId, target);
      const found = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM workspace_memberships
         WHERE id = ${membershipId}::uuid AND workspace_id = ${workspace.id}::uuid
           AND status <> 'ENDED'`;
      if (found.length === 0) throw new ApiException('NOT_FOUND');
      await lockRows('entity', 'workspace_memberships', [membershipId], 'UPDATE');
      const subject = await memberRow(tx, membershipId);
      if (eligible && (subject.status !== 'ACTIVE' || subject.organizationStatus !== 'ACTIVE')) {
        throw new ApiException('MEMBERSHIP_DEACTIVATED');
      }
      if (subject.reviewerEligible === eligible) {
        throw new ApiException('MEMBERSHIP_STATE_CONFLICT');
      }
      const at = await clockAfterLocks(tx);
      await tx.$executeRaw`
        UPDATE workspace_memberships SET reviewer_eligible = ${eligible}, updated_at = ${at}
         WHERE id = ${membershipId}::uuid`;
      await insertEvent(
        tx,
        'workspace_membership_id',
        membershipId,
        userId,
        eligible ? 'REVIEWER_GRANTED' : 'REVIEWER_REVOKED',
        at,
      );
      // The target's rooms are checked again (a harmless recheck for a grant or a revoke).
      const signals = [scopeSignal('workspace', workspace.id)];
      context.afterCommit(async () => {
        await this.revocation.revoke(subject.userId);
        this.publisher.publish(signals);
      });
      // A revocation only: a grant is never replayed by a restore (System Design §5.4.4).
      if (!eligible) {
        context.afterCommit(() =>
          this.journal.record([
            {
              type: 'REVIEWER_REVOKED',
              userId: subject.userId,
              organizationId: workspace.organizationId,
              workspaceId: workspace.id,
              membershipId,
            },
          ]),
        );
      }
      return toWorkspaceMember(await memberRow(tx, membershipId));
    });
  }

  /** Runs one workspace write in a transaction and logs its outcome: OK, or the error code. */
  private async logged<T>(
    event: WorkspaceEvent,
    userId: string,
    target: LogTarget,
    work: (context: TransactionContext, target: LogTarget) => Promise<T>,
  ): Promise<T> {
    let result: T;
    try {
      result = await runInTransaction(this.prisma, (context) => work(context, target), {
        label: event,
      });
    } catch (error: unknown) {
      if (error instanceof ApiException) this.log('warn', event, error.code, userId, target);
      throw error;
    }
    this.log('info', event, 'OK', userId, target);
    return result;
  }

  private log(
    level: 'info' | 'warn',
    event: WorkspaceEvent,
    outcome: string,
    userId: string,
    target: LogTarget,
  ): void {
    this.logger.write(level, { event, outcome, userId, ...target }, 'Workspace action');
  }
}
