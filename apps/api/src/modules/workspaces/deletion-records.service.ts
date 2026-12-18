import { Injectable } from '@nestjs/common';
import type { DeletionRecord, PageQuery } from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { Prisma } from '../../generated/prisma/client';
import { findWorkspace, requireWorkspaceAdministrator } from '../organizations/access';
import { type Page, toPage } from '../organizations/organizations.service';
import { inReadOnlySnapshot } from './board-summary.service';

interface RecordRow {
  readonly cardId: string;
  readonly deletedBy: { readonly userId: string; readonly name: string };
  readonly deletedAt: Date;
}

/**
 * The deletion records of a workspace (ERD Q-17, AC-47): the cards purged from it, newest first.
 * A record outlives its card and holds IDs and times only, so the page names no card content.
 */
@Injectable()
export class DeletionRecordsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A page ordered by `deletedAt`, then card ID, both descending. Readable by an active Workspace
   * Owner of the workspace or an active Organization Owner of its organization, with the
   * wrong-actor answers of requireWorkspaceAdministrator (404 for a caller outside the workspace,
   * 403 for a member who is not an owner). A cursor is the card ID of a record of this workspace,
   * which is never deleted; any other cursor is a 400.
   */
  page(userId: string, workspaceId: string, query: PageQuery): Promise<Page<DeletionRecord>> {
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      const workspace = await findWorkspace(tx, workspaceId);
      if (workspace === null) throw new ApiException('NOT_FOUND');
      await requireWorkspaceAdministrator(tx, workspace, userId);
      let after = Prisma.sql`TRUE`;
      if (query.cursor !== undefined) {
        const found = await tx.$queryRaw<{ cardId: string }[]>`
          SELECT card_id AS "cardId" FROM card_deletion_records
           WHERE card_id = ${query.cursor}::uuid AND workspace_id = ${workspaceId}::uuid`;
        if (found.length === 0) {
          throw new RequestValidationException([
            { code: 'VALIDATION_ERROR', field: 'query.cursor', message: 'Unknown cursor' },
          ]);
        }
        // The position is read in the database, so the microseconds a JavaScript Date drops still
        // decide the order.
        after = Prisma.sql`(x.deleted_at, x.card_id) < (
          SELECT deleted_at, card_id FROM card_deletion_records WHERE card_id = ${query.cursor}::uuid)`;
      }
      const rows = await tx.$queryRaw<RecordRow[]>`
        SELECT x.card_id AS "cardId",
               jsonb_build_object('userId', u.id, 'name', u.name) AS "deletedBy",
               x.deleted_at AS "deletedAt"
          FROM card_deletion_records x
          JOIN users u ON u.id = x.deleted_by_user_id
         WHERE x.workspace_id = ${workspaceId}::uuid AND ${after}
         ORDER BY x.deleted_at DESC, x.card_id DESC
         LIMIT ${query.limit + 1}`;
      return toPage(rows, query.limit, (row) => row.cardId, toRecord);
    });
  }
}

function toRecord(row: RecordRow): DeletionRecord {
  return { cardId: row.cardId, deletedBy: row.deletedBy, deletedAt: row.deletedAt.toISOString() };
}
