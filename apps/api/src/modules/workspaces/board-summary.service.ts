import { Injectable } from '@nestjs/common';
import {
  type BoardCard,
  type BoardColumn,
  type BoardSortMode,
  type BoardSummary,
  type CardDeletion,
  type CardOutcome,
  type CardPriority,
  type CardStatus,
  cardStatusSchema,
  type OpenCase,
} from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { effectiveMembers, type EffectiveMember, heldRolesOf } from '../cards/card-policy';
import { signContext } from '../cards/context-ref';
import { requireWorkspaceMember } from '../organizations/access';
import { type BoardRow, toBoard } from './boards.service';

/**
 * Runs `work` in one short REPEATABLE READ, READ ONLY transaction (System Design §4.6, §4.8.3):
 * every query sees the snapshot of the first one, so a revision and the cards read after it
 * always belong together. It takes no lock and cannot write.
 */
export function inReadOnlySnapshot<T>(
  prisma: PrismaClient,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      // Must come before the first query, which is what takes the snapshot.
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return work(tx);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

interface SummaryHeadRow extends BoardRow {
  readonly organizationId: string;
  readonly workspaceName: string;
  readonly workspaceStatus: 'PENDING_ACTIVATION' | 'ACTIVE';
  readonly reviewRequired: boolean;
  readonly timezone: string;
  readonly labels: Record<CardStatus, string>;
  readonly sortMode: BoardSortMode | null;
}

/** The columns of the card's outcome change, read next to the card. */
export interface OutcomeColumns {
  readonly outcomeChangeId: string | null;
  readonly outcomeFinality: CardOutcome['finality'] | null;
  readonly outcomeChangeType: string | null;
  readonly outcomeClosesAt: Date | null;
}

/**
 * The card's `outcome` (design.md 5.1): null when the card has no outcome change, as a card that is
 * not `DONE` or `CANCELLED`. A resolution has no window, so its `finalAt` is null (FR-30).
 */
export function toOutcome(row: OutcomeColumns): CardOutcome | null {
  if (row.outcomeChangeId === null || row.outcomeFinality === null) return null;
  return {
    changeId: row.outcomeChangeId,
    finality: row.outcomeFinality,
    finalAt:
      row.outcomeChangeType === 'RESOLUTION_APPLIED'
        ? null
        : (row.outcomeClosesAt?.toISOString() ?? null),
  };
}

/** The columns of the card's active deletion request, read next to the card. */
export interface DeletionColumns {
  readonly deletionStatus: CardDeletion['state'] | null;
  readonly deletionClosesAt: Date | null;
}

/**
 * The card's `deletion` (FR-33): null with no active request. `earliestDeletionAt` is the end of
 * the request change's window, the only place the time is kept (ERD §1).
 */
export function toDeletion(row: DeletionColumns): CardDeletion | null {
  if (row.deletionStatus === null || row.deletionClosesAt === null) return null;
  return { state: row.deletionStatus, earliestDeletionAt: row.deletionClosesAt.toISOString() };
}

interface CardRow extends OutcomeColumns {
  readonly id: string;
  readonly title: string;
  readonly status: CardStatus;
  readonly priority: CardPriority;
  readonly dueAt: Date | null;
  readonly columnPosition: number;
  readonly revisionRequested: boolean;
  readonly version: bigint;
  readonly lastChangeSequence: bigint;
  readonly issuedAt: Date;
  readonly openCase: OpenCase | null;
  readonly createdAt: Date;
  readonly assigneeId: string;
  readonly assigneeName: string;
  readonly reviewerId: string | null;
  readonly reviewerName: string | null;
}

const REVIEW_STATUSES: readonly CardStatus[] = ['AWAITING_REVIEW', 'IN_REVIEW'];

function toCard(
  row: CardRow,
  members: ReadonlyMap<string, EffectiveMember>,
  reviewRequired: boolean,
  contextRef: string,
  deletion: CardDeletion | null,
): BoardCard {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    priority: row.priority,
    dueAt: row.dueAt?.toISOString() ?? null,
    columnPosition: row.columnPosition,
    revisionRequested: row.revisionRequested,
    version: Number(row.version),
    contextRef,
    createdAt: row.createdAt.toISOString(),
    assignee: { id: row.assigneeId, name: row.assigneeName },
    reviewer:
      row.reviewerId === null || row.reviewerName === null
        ? null
        : { id: row.reviewerId, name: row.reviewerName },
    heldRoles: heldRolesOf(members, reviewRequired, {
      status: row.status,
      assigneeUserId: row.assigneeId,
      reviewerUserId: row.reviewerId,
    }),
    openCase: row.openCase,
    outcome: toOutcome(row),
    deletion,
  };
}

@Injectable()
export class BoardSummaryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /**
   * The board summary snapshot for a reader of the board's workspace (FR-10, FR-13, FR-39): the
   * board with its revision, the workspace, the caller's sort mode (MANUAL without a stored
   * preference) and one column per status of the review policy, in workflow order, each with its
   * label and its cards in the shared order, each with its assignments on hold. The server never
   * applies the personal sort. Runs a fixed number of queries, whatever the card count; an unknown
   * board answers 404 NOT_FOUND, and a caller who cannot read the workspace the answers of
   * requireWorkspaceMember.
   */
  read(userId: string, boardId: string): Promise<BoardSummary> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      // The board first: its revision fixes the snapshot every later query reads.
      const [head] = await tx.$queryRaw<SummaryHeadRow[]>`
        SELECT b.id, b.workspace_id AS "workspaceId", b.name, b.description,
               b.status::text AS status, b.archived_at AS "archivedAt",
               b.board_revision AS "boardRevision",
               w.organization_id AS "organizationId", w.name AS "workspaceName",
               w.status::text AS "workspaceStatus", w.review_required AS "reviewRequired",
               w.timezone,
               (SELECT jsonb_object_agg(l.status::text, l.display_name)
                  FROM workspace_status_labels l WHERE l.workspace_id = w.id) AS labels,
               (SELECT p.sort_mode::text FROM user_board_preferences p
                 WHERE p.board_id = b.id AND p.user_id = ${userId}::uuid) AS "sortMode"
          FROM boards b JOIN workspaces w ON w.id = b.workspace_id
         WHERE b.id = ${boardId}::uuid`;
      if (head === undefined) throw new ApiException('NOT_FOUND');
      await requireWorkspaceMember(
        tx,
        {
          id: head.workspaceId,
          organizationId: head.organizationId,
          name: head.workspaceName,
          status: head.workspaceStatus,
        },
        userId,
      );
      // One query for every card with its users and its CREATED change: no per-card query.
      const cards = await tx.$queryRaw<CardRow[]>`
        SELECT c.id, c.title, c.status::text AS status, c.priority::text AS priority,
               c.due_at AS "dueAt", c.column_position AS "columnPosition",
               c.revision_requested AS "revisionRequested", c.version, now() AS "issuedAt",
               COALESCE((SELECT max(ch.sequence) FROM card_changes ch WHERE ch.card_id = c.id), 0)
                 AS "lastChangeSequence",
               (SELECT jsonb_build_object('caseId', d.id, 'origin', d.origin)
                  FROM dispute_cases d WHERE d.card_id = c.id AND d.status = 'OPEN') AS "openCase",
               created.persisted_at AS "createdAt",
               oc.id AS "outcomeChangeId", oc.finality::text AS "outcomeFinality",
               oc.change_type::text AS "outcomeChangeType",
               oc.dispute_closes_at AS "outcomeClosesAt",
               a.id AS "assigneeId", a.name AS "assigneeName",
               r.id AS "reviewerId", r.name AS "reviewerName"
          FROM cards c
          JOIN card_changes created ON created.card_id = c.id AND created.change_type = 'CREATED'
          LEFT JOIN card_changes oc ON oc.id = c.outcome_change_id
                                   AND c.status IN ('DONE', 'CANCELLED')
          JOIN users a ON a.id = c.assignee_user_id
          LEFT JOIN users r ON r.id = c.reviewer_user_id
         WHERE c.board_id = ${boardId}::uuid
         ORDER BY c.column_position, c.id`;
      // A query of its own, not columns of the card query: pg_stat_activity cuts a statement at
      // 1024 bytes, and the integration test finds the card query there by its FROM clause.
      const deletionRows = await tx.$queryRaw<(DeletionColumns & { cardId: string })[]>`
        SELECT dr.card_id AS "cardId", dr.status::text AS "deletionStatus",
               dc.dispute_closes_at AS "deletionClosesAt"
          FROM card_deletion_requests dr
          JOIN card_changes dc ON dc.id = dr.change_id
          JOIN cards c ON c.id = dr.card_id
         WHERE c.board_id = ${boardId}::uuid AND dr.status IN ('PENDING', 'PURGE_AUTHORIZED')`;
      const deletions = new Map(deletionRows.map((row) => [row.cardId, toDeletion(row)]));
      // One query for the holds of every card (FR-20, Q-05): the workspace's effective members.
      const members = await effectiveMembers(tx, head.workspaceId);
      // A card in a review status cannot exist without review: the policy locks at the first
      // card (FR-11). Such a card has no column and is not shown.
      const columns: BoardColumn[] = cardStatusSchema.options
        .filter((status) => head.reviewRequired || !REVIEW_STATUSES.includes(status))
        .map((status) => ({ status, label: head.labels[status], cards: [] }));
      for (const card of cards) {
        columns
          .find((column) => column.status === card.status)
          ?.cards.push(
            toCard(
              card,
              members,
              head.reviewRequired,
              signContext(this.config.env.emailedTokenKeys, {
                kind: 'CARD',
                actorId: userId,
                cardId: card.id,
                version: Number(card.version),
                lastChangeSequence: card.lastChangeSequence,
                issuedAt: card.issuedAt,
              }),
              deletions.get(card.id) ?? null,
            ),
          );
      }
      return {
        board: toBoard(head),
        workspace: {
          id: head.workspaceId,
          name: head.workspaceName,
          reviewRequired: head.reviewRequired,
          timezone: head.timezone,
        },
        sortMode: head.sortMode ?? 'MANUAL',
        columns,
      };
    });
  }
}
