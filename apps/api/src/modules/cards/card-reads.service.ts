import { Injectable } from '@nestjs/common';
import type {
  BoardStatus,
  CardAttachment,
  CardDetail,
  CardPriority,
  CardStatus,
  OpenCase,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { requireWorkspaceMember, type WorkspaceRef } from '../organizations/access';
import {
  inReadOnlySnapshot,
  toDeletion,
  toOutcome,
  type DeletionColumns,
  type OutcomeColumns,
} from '../workspaces/board-summary.service';
import { effectiveMembers, heldRolesOf } from './card-policy';
import { signContext } from './context-ref';

interface CardDetailRow extends OutcomeColumns, DeletionColumns {
  readonly id: string;
  readonly boardId: string;
  readonly workspace: WorkspaceRef;
  readonly title: string;
  readonly description: string | null;
  readonly status: CardStatus;
  readonly priority: CardPriority;
  readonly dueAt: Date | null;
  readonly assigneeId: string;
  readonly assigneeName: string;
  readonly reviewerId: string | null;
  readonly reviewerName: string | null;
  readonly revisionRequested: boolean;
  readonly columnPosition: number;
  readonly version: bigint;
  readonly lastChangeSequence: bigint;
  readonly issuedAt: Date;
  readonly openCase: OpenCase | null;
  readonly firstStartedAt: Date | null;
  readonly effectiveCompletedAt: Date | null;
  readonly createdAt: Date;
  readonly boardStatus: BoardStatus;
  readonly reviewRequired: boolean;
}

@Injectable()
export class CardReadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /**
   * The card for a reader of its workspace (FR-10), in one snapshot with no lock, as the board
   * summary is read. An unknown card answers 404 NOT_FOUND, and a caller who cannot read the
   * workspace the answers of requireWorkspaceMember. `heldRoles` is derived from the memberships
   * in the same snapshot (FR-20). `attachments` lists the active files, at most the configured
   * maximum, oldest first.
   */
  read(userId: string, cardId: string): Promise<CardDetail> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      const [row] = await tx.$queryRaw<CardDetailRow[]>`
        SELECT c.id, c.board_id AS "boardId",
               jsonb_build_object('id', w.id, 'organizationId', w.organization_id,
                                  'name', w.name, 'status', w.status) AS workspace,
               c.title, c.description, c.status::text AS status, c.priority::text AS priority,
               c.due_at AS "dueAt", a.id AS "assigneeId", a.name AS "assigneeName",
               r.id AS "reviewerId", r.name AS "reviewerName",
               c.revision_requested AS "revisionRequested", c.column_position AS "columnPosition",
               c.version, now() AS "issuedAt",
               COALESCE((SELECT max(ch.sequence) FROM card_changes ch WHERE ch.card_id = c.id), 0)
                 AS "lastChangeSequence",
               (SELECT jsonb_build_object('caseId', d.id, 'origin', d.origin)
                  FROM dispute_cases d WHERE d.card_id = c.id AND d.status = 'OPEN') AS "openCase",
               oc.id AS "outcomeChangeId", oc.finality::text AS "outcomeFinality",
               oc.change_type::text AS "outcomeChangeType",
               oc.dispute_closes_at AS "outcomeClosesAt",
               dr.status::text AS "deletionStatus", dc.dispute_closes_at AS "deletionClosesAt",
               c.first_started_at AS "firstStartedAt",
               c.effective_completed_at AS "effectiveCompletedAt",
               created.persisted_at AS "createdAt", b.status::text AS "boardStatus",
               w.review_required AS "reviewRequired"
          FROM cards c
          JOIN boards b ON b.id = c.board_id
          JOIN workspaces w ON w.id = c.workspace_id
          JOIN card_changes created ON created.card_id = c.id AND created.change_type = 'CREATED'
          LEFT JOIN card_changes oc ON oc.id = c.outcome_change_id
                                   AND c.status IN ('DONE', 'CANCELLED')
          LEFT JOIN card_deletion_requests dr ON dr.card_id = c.id
                                             AND dr.status IN ('PENDING', 'PURGE_AUTHORIZED')
          LEFT JOIN card_changes dc ON dc.id = dr.change_id
          JOIN users a ON a.id = c.assignee_user_id
          LEFT JOIN users r ON r.id = c.reviewer_user_id
         WHERE c.id = ${cardId}::uuid`;
      if (row === undefined) throw new ApiException('NOT_FOUND');
      await requireWorkspaceMember(tx, row.workspace, userId);
      const members = await effectiveMembers(tx, row.workspace.id);
      const files = await tx.$queryRaw<
        (Omit<CardAttachment, 'uploadedAt'> & { uploadedAt: Date })[]
      >`
        SELECT a.id, a.original_filename AS filename, a.size_bytes::integer AS "sizeBytes",
               a.content_type AS "contentType",
               jsonb_build_object('id', u.id, 'name', u.name) AS uploader,
               added.persisted_at AS "uploadedAt"
          FROM attachments a
          JOIN card_changes added ON added.id = a.added_change_id
          JOIN users u ON u.id = added.actor_user_id
         WHERE a.card_id = ${cardId}::uuid AND a.state = 'ACTIVE'
         ORDER BY added.sequence`;
      return {
        id: row.id,
        boardId: row.boardId,
        workspaceId: row.workspace.id,
        title: row.title,
        description: row.description,
        status: row.status,
        priority: row.priority,
        dueAt: row.dueAt?.toISOString() ?? null,
        assignee: { id: row.assigneeId, name: row.assigneeName },
        reviewer:
          row.reviewerId === null || row.reviewerName === null
            ? null
            : { id: row.reviewerId, name: row.reviewerName },
        revisionRequested: row.revisionRequested,
        columnPosition: row.columnPosition,
        version: Number(row.version),
        contextRef: signContext(this.config.env.emailedTokenKeys, {
          kind: 'CARD',
          actorId: userId,
          cardId,
          version: Number(row.version),
          lastChangeSequence: row.lastChangeSequence,
          issuedAt: row.issuedAt,
        }),
        firstStartedAt: row.firstStartedAt?.toISOString() ?? null,
        effectiveCompletedAt: row.effectiveCompletedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        heldRoles: heldRolesOf(members, row.reviewRequired, {
          status: row.status,
          assigneeUserId: row.assigneeId,
          reviewerUserId: row.reviewerId,
        }),
        openCase: row.openCase,
        outcome: toOutcome(row),
        deletion: toDeletion(row),
        boardStatus: row.boardStatus,
        attachments: files.map((file) => ({ ...file, uploadedAt: file.uploadedAt.toISOString() })),
      };
    });
  }
}
