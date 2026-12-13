import { Injectable } from '@nestjs/common';
import type { CardHistoryItem, PageQuery } from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { requireWorkspaceMember, type WorkspaceRef } from '../organizations/access';
import { type Page, toPage } from '../organizations/organizations.service';
import { inReadOnlySnapshot } from '../workspaces/board-summary.service';

interface ChangeRow extends Omit<CardHistoryItem, 'sequence' | 'persistedAt' | 'disputeClosesAt'> {
  readonly sequence: bigint;
  readonly persistedAt: Date;
  readonly disputeClosesAt: Date | null;
}

@Injectable()
export class CardHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A page of the card's changes in `sequence` order (FR-24, ERD Q-06), for a reader of its
   * workspace (FR-10): an unknown card answers 404, a caller who cannot read the workspace the
   * answers of requireWorkspaceMember, a cursor that is not a change of this card 400. One
   * snapshot and the same number of queries whatever the page holds: the field and assignment
   * rows, the comment a comment change names and the file an attachment change names come with
   * their change.
   */
  page(userId: string, cardId: string, query: PageQuery): Promise<Page<CardHistoryItem>> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      const [card] = await tx.$queryRaw<{ workspace: WorkspaceRef }[]>`
        SELECT jsonb_build_object('id', w.id, 'organizationId', w.organization_id,
                                  'name', w.name, 'status', w.status) AS workspace
          FROM cards c JOIN workspaces w ON w.id = c.workspace_id
         WHERE c.id = ${cardId}::uuid`;
      if (card === undefined) throw new ApiException('NOT_FOUND');
      await requireWorkspaceMember(tx, card.workspace, userId);
      let after = 0n;
      if (query.cursor !== undefined) {
        const [found] = await tx.$queryRaw<{ sequence: bigint }[]>`
          SELECT sequence FROM card_changes
           WHERE id = ${query.cursor}::uuid AND card_id = ${cardId}::uuid`;
        if (found === undefined) {
          throw new RequestValidationException([
            { code: 'VALIDATION_ERROR', field: 'query.cursor', message: 'Unknown cursor' },
          ]);
        }
        after = found.sequence;
      }
      const rows = await tx.$queryRaw<ChangeRow[]>`
        SELECT ch.id, ch.sequence, ch.change_type::text AS "changeType",
               jsonb_build_object('id', actor.id, 'name', actor.name) AS actor,
               ch.from_status::text AS "fromStatus", ch.to_status::text AS "toStatus",
               ch.work_summary AS "workSummary", ch.reason,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                  'field', f.field, 'before', f.before_value,
                                  'after', f.after_value) ORDER BY f.field)
                           FROM card_field_changes f WHERE f.change_id = ch.id),
                        '[]'::jsonb) AS fields,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                  'role', a.role,
                                  'previous', CASE WHEN p.id IS NULL THEN NULL
                                              ELSE jsonb_build_object('id', p.id, 'name', p.name)
                                              END,
                                  'next', jsonb_build_object('id', n.id, 'name', n.name),
                                  'reason', a.reason) ORDER BY a.role)
                           FROM card_assignment_changes a
                           JOIN users n ON n.id = a.new_user_id
                           LEFT JOIN users p ON p.id = a.previous_user_id
                          WHERE a.change_id = ch.id),
                        '[]'::jsonb) AS assignments,
               CASE WHEN ch.comment_id IS NULL THEN NULL
                    ELSE jsonb_build_object('id', ch.comment_id, 'versionNo', cv.version_no)
                    END AS comment,
               CASE WHEN file.id IS NULL THEN NULL
                    ELSE jsonb_build_object('id', file.id, 'filename', file.original_filename,
                                            'sizeBytes', file.size_bytes,
                                            'contentType', file.content_type,
                                            'state', file.state)
                    END AS attachment,
               ch.persisted_at AS "persistedAt", ch.dispute_closes_at AS "disputeClosesAt",
               ch.finality::text AS finality
          FROM card_changes ch
          JOIN users actor ON actor.id = ch.actor_user_id
          LEFT JOIN comment_versions cv ON cv.id = ch.comment_version_id
          LEFT JOIN attachments file
                 ON ch.change_type IN ('ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED')
                AND (file.added_change_id = ch.id OR file.removed_change_id = ch.id)
         WHERE ch.card_id = ${cardId}::uuid AND ch.sequence > ${after}
         ORDER BY ch.sequence
         LIMIT ${query.limit + 1}`;
      return toPage(rows, query.limit, (row) => row.id, toItem);
    });
  }
}

function toItem(row: ChangeRow): CardHistoryItem {
  return {
    ...row,
    sequence: Number(row.sequence),
    persistedAt: row.persistedAt.toISOString(),
    disputeClosesAt: row.disputeClosesAt?.toISOString() ?? null,
  };
}
