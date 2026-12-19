import { Injectable } from '@nestjs/common';
import type {
  InboxPageQuery,
  MarkReadResult,
  NotificationItem,
  UnreadCount,
} from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { Prisma } from '../../generated/prisma/client';
import { workspaceReadableBy } from '../organizations/access';
import { type Page, toPage } from '../organizations/organizations.service';
import { notificationSignals, RealtimePublisher } from '../realtime/realtime-publisher';
import { inReadOnlySnapshot } from '../workspaces/board-summary.service';

interface NotificationRow extends Omit<
  NotificationItem,
  'createdAt' | 'readAt' | 'disputeClosesAt'
> {
  readonly createdAt: Date;
  readonly readAt: Date | null;
  readonly disputeClosesAt: Date | null;
  /** `created_at` as UTC text with its microseconds, for the cursor. */
  readonly position: string;
}

/** The text form of `position`: what the page's query writes, and all a cursor may carry. */
const CURSOR_TIME = /^(\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The cursor after `row`: its position in the list, `<time>|<id>`, in base64url. */
function cursorOf(row: NotificationRow): string {
  return Buffer.from(`${row.position}|${row.id}`, 'utf8').toString('base64url');
}

/**
 * The position a cursor carries, or undefined when it is not one this list wrote. The time must
 * be a real instant in the text form of `position`, so its cast in the query cannot fail: a
 * pattern alone lets through dates such as February 30, which PostgreSQL refuses with an error.
 */
function positionOf(cursor: string): { readonly time: string; readonly id: string } | undefined {
  const [time = '', id = '', ...rest] = Buffer.from(cursor, 'base64url')
    .toString('utf8')
    .split('|');
  const year = CURSOR_TIME.exec(time)?.[1];
  if (rest.length > 0 || year === undefined || Number(year) < 1970 || !CURSOR_ID.test(id)) {
    return undefined;
  }
  const instant = new Date(time);
  if (Number.isNaN(instant.getTime())) return undefined;
  if (instant.toISOString().slice(0, 23) !== time.slice(0, 23)) return undefined;
  return { time, id };
}

/**
 * Whether the caller may read the notification's card now: the read rule of the card's workspace
 * (FR-10), as the SQL condition every inbox query adds. A notification of a card the caller cannot
 * read is hidden, not deleted, so it is back when access returns (FR-25, AC-13). Needs `c` (the
 * card) and `w` (its workspace) in the query.
 */
const readable = (userId: string): Prisma.Sql =>
  workspaceReadableBy(Prisma.sql`w.id`, Prisma.sql`w.organization_id`, userId);

/**
 * The caller's inbox (FR-25). Every query filters by the recipient and by `readable`, in SQL, so
 * a page is full whatever is hidden and the count is exact. No query takes a lock of the
 * hierarchy (the mark-read `UPDATE` locks only the notification row it changes) and none writes a
 * card change: a notification is read state of its recipient only.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly publisher: RealtimePublisher,
  ) {}

  /**
   * A page of the caller's visible notifications, newest first (`createdAt`, then ID; ERD Q-09),
   * with the card's current title. The cursor carries its own position, so no row is looked up
   * for it: the page after a notification that is hidden since, or gone with its card's purge,
   * answers exactly as the page after one that still exists, and a cursor tells nothing about
   * whose notification it was. A cursor that does not decode is a 400.
   */
  page(userId: string, query: InboxPageQuery): Promise<Page<NotificationItem>> {
    let after = Prisma.sql`TRUE`;
    if (query.cursor !== undefined) {
      const position = positionOf(query.cursor);
      if (position === undefined) {
        throw new RequestValidationException([
          { code: 'VALIDATION_ERROR', field: 'query.cursor', message: 'Unknown cursor' },
        ]);
      }
      after = Prisma.sql`(n.created_at, n.id) < (${position.time}::timestamptz, ${position.id}::uuid)`;
    }
    return inReadOnlySnapshot(this.prisma, async (tx) => {
      const rows = await tx.$queryRaw<NotificationRow[]>`
        SELECT n.id, n.event_type::text AS "eventType", n.created_at AS "createdAt",
               n.read_at AS "readAt",
               CASE WHEN a.id IS NULL THEN NULL
                    ELSE jsonb_build_object('id', a.id, 'name', a.name) END AS actor,
               jsonb_build_object('id', c.id, 'title', c.title, 'boardId', c.board_id,
                                  'workspaceId', c.workspace_id) AS card,
               n.card_change_id AS "cardChangeId",
               ch.dispute_closes_at AS "disputeClosesAt",
               to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                 AS position
          FROM notifications n
          JOIN cards c ON c.id = n.card_id
          JOIN workspaces w ON w.id = c.workspace_id
          LEFT JOIN users a ON a.id = n.actor_user_id
          LEFT JOIN card_changes ch ON ch.id = n.card_change_id
         WHERE n.recipient_user_id = ${userId}::uuid AND ${readable(userId)} AND ${after}
         ORDER BY n.created_at DESC, n.id DESC
         LIMIT ${query.limit + 1}`;
      return toPage(rows, query.limit, cursorOf, toItem);
    });
  }

  /** The exact number of the caller's visible unread notifications (no cap). */
  async unreadCount(userId: string): Promise<UnreadCount> {
    const [row] = await this.prisma.$queryRaw<{ unreadCount: number }[]>`
      SELECT count(*)::int AS "unreadCount"
        FROM notifications n
        JOIN cards c ON c.id = n.card_id
        JOIN workspaces w ON w.id = c.workspace_id
       WHERE n.recipient_user_id = ${userId}::uuid AND n.read_at IS NULL AND ${readable(userId)}`;
    return { unreadCount: row?.unreadCount ?? 0 };
  }

  /**
   * Marks the caller's own visible notification read. One statement: `read_at` keeps the value it
   * has, so the first time wins and a repeat answers it again. Another person's notification, a
   * hidden one and an unknown ID all answer 404, which tells nothing about a card the caller may
   * not read. The first read tells the caller's other tabs (the badge), a repeat tells no one.
   */
  async markRead(userId: string, notificationId: string): Promise<MarkReadResult> {
    const rows = await this.prisma.$queryRaw<
      { notificationId: string; readAt: Date; firstRead: boolean }[]
    >`
      UPDATE notifications n SET read_at = COALESCE(n.read_at, clock_timestamp())
        FROM cards c JOIN workspaces w ON w.id = c.workspace_id
       WHERE n.id = ${notificationId}::uuid AND n.recipient_user_id = ${userId}::uuid
         AND c.id = n.card_id AND ${readable(userId)}
      RETURNING n.id AS "notificationId", n.read_at AS "readAt",
                old.read_at IS NULL AS "firstRead"`;
    const [row] = rows;
    if (row === undefined) throw new ApiException('NOT_FOUND');
    // The statement has committed (autocommit). A repeat changed nothing, so it signals nothing.
    if (row.firstRead) this.publisher.publish(notificationSignals([userId]));
    return { notificationId: row.notificationId, readAt: row.readAt.toISOString() };
  }
}

function toItem(row: NotificationRow): NotificationItem {
  return {
    id: row.id,
    eventType: row.eventType,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    actor: row.actor,
    card: row.card,
    cardChangeId: row.cardChangeId,
    disputeClosesAt: row.disputeClosesAt?.toISOString() ?? null,
  };
}
