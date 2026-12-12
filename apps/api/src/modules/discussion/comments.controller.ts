import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  type CommentCommandResult,
  type CommentItem,
  type CommentVersionItem,
  type CreateCommentRequest,
  createCommentRequestSchema,
  type DeleteCommentRequest,
  deleteCommentRequestSchema,
  type EditCommentRequest,
  editCommentRequestSchema,
  idParamSchema,
  type PageQuery,
  pageQuerySchema,
} from '@workaholyx/contracts';
import { RateLimit } from '../../common/http/rate-limit';
import { CARD_WRITE_LIMIT } from '../cards/cards.controller';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import type { Page } from '../organizations/organizations.service';
import { type CommentCommandAnswer, CommentsService } from './comments.service';

/**
 * Comments. Every route needs a verified session. A command answers its stored outcome, so a
 * first request and its duplicate get the same status (200 for an applied or recorded outcome, the
 * refusal's own status for a stored refusal); the commands share `card.write` with the card commands, and
 * the two pages have no limit, as every read.
 */
@Controller()
export class CommentsController {
  constructor(private readonly comments: CommentsService) {}

  @Post('cards/:cardId/comments')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  create(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: createCommentRequestSchema }) input: CreateCommentRequest,
  ): Promise<CommentCommandResult> {
    return this.comments.create(session.userId, cardId, input);
  }

  @Patch('comments/:commentId')
  @RateLimit(CARD_WRITE_LIMIT)
  edit(
    @CurrentUser() session: FoundSession,
    @Param('commentId', { schema: idParamSchema }) commentId: string,
    @Body({ schema: editCommentRequestSchema }) input: EditCommentRequest,
  ): Promise<CommentCommandAnswer> {
    return this.comments.edit(session.userId, commentId, input);
  }

  @Post('comments/:commentId/delete')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  delete(
    @CurrentUser() session: FoundSession,
    @Param('commentId', { schema: idParamSchema }) commentId: string,
    @Body({ schema: deleteCommentRequestSchema }) input: DeleteCommentRequest,
  ): Promise<CommentCommandAnswer> {
    return this.comments.delete(session.userId, commentId, input);
  }

  @Get('cards/:cardId/comments')
  page(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): Promise<Page<CommentItem>> {
    return this.comments.page(session.userId, cardId, query);
  }

  @Get('comments/:commentId/versions')
  versions(
    @CurrentUser() session: FoundSession,
    @Param('commentId', { schema: idParamSchema }) commentId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): Promise<Page<CommentVersionItem>> {
    return this.comments.versions(session.userId, commentId, query);
  }
}
