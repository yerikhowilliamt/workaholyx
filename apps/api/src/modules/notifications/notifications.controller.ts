import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  idParamSchema,
  type InboxPageQuery,
  inboxPageQuerySchema,
  type MarkReadResult,
  type NotificationItem,
  type UnreadCount,
} from '@workaholyx/contracts';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import type { Page } from '../organizations/organizations.service';
import { NotificationsService } from './notifications.service';

/**
 * The caller's inbox. Every route needs a verified session and reaches only the caller's own
 * notifications. No route has a rate limit: the page and the count are reads, and the mark-read is
 * idempotent, touches one row of the caller and fans out nothing.
 */
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  page(
    @CurrentUser() session: FoundSession,
    @Query({ schema: inboxPageQuerySchema }) query: InboxPageQuery,
  ): Promise<Page<NotificationItem>> {
    return this.notifications.page(session.userId, query);
  }

  @Get('unread-count')
  unreadCount(@CurrentUser() session: FoundSession): Promise<UnreadCount> {
    return this.notifications.unreadCount(session.userId);
  }

  @Post(':notificationId/read')
  @HttpCode(200)
  markRead(
    @CurrentUser() session: FoundSession,
    @Param('notificationId', { schema: idParamSchema }) notificationId: string,
  ): Promise<MarkReadResult> {
    return this.notifications.markRead(session.userId, notificationId);
  }
}
