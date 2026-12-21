import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  type CardCancelRequest,
  cardCancelRequestSchema,
  type CardCommandResult,
  type CardDetail,
  type CardHistoryItem,
  type CardMetadataEditRequest,
  cardMetadataEditRequestSchema,
  type CardMoveRequest,
  cardMoveRequestSchema,
  type CardMoveResult,
  type CardRequestDeletionRequest,
  cardRequestDeletionRequestSchema,
  type CardReplaceAssignmentRequest,
  cardReplaceAssignmentRequestSchema,
  type CardRevisionRequest,
  cardRevisionRequestSchema,
  type CardSubmissionRequest,
  cardSubmissionRequestSchema,
  type CardTransitionRequest,
  cardTransitionRequestSchema,
  type CreateCardRequest,
  createCardRequestSchema,
  historyPageQuerySchema,
  idParamSchema,
  type PageQuery,
} from '@workaholyx/contracts';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import type { Page } from '../organizations/organizations.service';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { CardAssignmentsService } from './card-assignments.service';
import { type CardCommandAnswer, CardCommandsService } from './card-commands.service';
import { CardDeletionService } from './card-deletion.service';
import { CardHistoryService } from './card-history.service';
import { CardMetadataService } from './card-metadata.service';
import { CardReadsService } from './card-reads.service';
import { CardReorderService } from './card-reorder.service';
import { CardWorkflowService } from './card-workflow.service';

/**
 * Every card command shares one limit per account: a board session moves many cards, so it is
 * five times `workspace.write`. Reads have none.
 */
export const CARD_WRITE_LIMIT: RateLimitOptions = {
  name: 'card.write',
  by: 'account',
  limit: 600,
  windowSeconds: 3600,
};

/**
 * Cards. Every route needs a verified session. A command answers its stored outcome, so a first
 * request and its duplicate get the same status: 200 for an applied outcome, the refusal's own
 * status for a stored refusal.
 */
@Controller()
export class CardsController {
  constructor(
    private readonly commands: CardCommandsService,
    private readonly reads: CardReadsService,
    private readonly workflow: CardWorkflowService,
    private readonly metadata: CardMetadataService,
    private readonly assignments: CardAssignmentsService,
    private readonly reorder: CardReorderService,
    private readonly history: CardHistoryService,
    private readonly deletion: CardDeletionService,
  ) {}

  @Post('boards/:boardId/cards')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  create(
    @CurrentUser() session: FoundSession,
    @Param('boardId', { schema: idParamSchema }) boardId: string,
    @Body({ schema: createCardRequestSchema }) input: CreateCardRequest,
  ): Promise<CardCommandResult> {
    return this.commands.create(session.userId, boardId, input);
  }

  @Post('cards/:cardId/start')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  start(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardTransitionRequestSchema }) input: CardTransitionRequest,
  ): Promise<CardCommandAnswer> {
    return this.workflow.transition('card.start', session.userId, cardId, input);
  }

  @Post('cards/:cardId/submit')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  submit(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardSubmissionRequestSchema }) input: CardSubmissionRequest,
  ): Promise<CardCommandAnswer> {
    return this.workflow.transition('card.submit', session.userId, cardId, input);
  }

  @Post('cards/:cardId/complete')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  complete(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardSubmissionRequestSchema }) input: CardSubmissionRequest,
  ): Promise<CardCommandAnswer> {
    return this.workflow.transition('card.complete', session.userId, cardId, input);
  }

  @Post('cards/:cardId/begin-review')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  beginReview(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardTransitionRequestSchema }) input: CardTransitionRequest,
  ): Promise<CardCommandAnswer> {
    return this.workflow.transition('card.begin-review', session.userId, cardId, input);
  }

  @Post('cards/:cardId/request-revision')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  requestRevision(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardRevisionRequestSchema }) input: CardRevisionRequest,
  ): Promise<CardCommandAnswer> {
    return this.workflow.transition('card.request-revision', session.userId, cardId, input);
  }

  @Post('cards/:cardId/approve')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  approve(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardTransitionRequestSchema }) input: CardTransitionRequest,
  ): Promise<CardCommandAnswer> {
    return this.workflow.transition('card.approve', session.userId, cardId, input);
  }

  @Post('cards/:cardId/cancel')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  cancel(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardCancelRequestSchema }) input: CardCancelRequest,
  ): Promise<CardCommandAnswer> {
    return this.workflow.cancel(session.userId, cardId, input);
  }

  @Post('cards/:cardId/request-deletion')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  requestDeletion(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardRequestDeletionRequestSchema }) input: CardRequestDeletionRequest,
  ): Promise<CardCommandAnswer> {
    return this.deletion.request(session.userId, cardId, input);
  }

  @Patch('cards/:cardId')
  @RateLimit(CARD_WRITE_LIMIT)
  edit(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardMetadataEditRequestSchema }) input: CardMetadataEditRequest,
  ): Promise<CardCommandAnswer> {
    return this.metadata.edit(session.userId, cardId, input);
  }

  @Post('cards/:cardId/replace-assignment')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  replaceAssignment(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardReplaceAssignmentRequestSchema }) input: CardReplaceAssignmentRequest,
  ): Promise<CardCommandAnswer> {
    return this.assignments.replace(session.userId, cardId, input);
  }

  @Post('cards/:cardId/move')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  move(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: cardMoveRequestSchema }) input: CardMoveRequest,
  ): Promise<CardMoveResult> {
    return this.reorder.move(session.userId, cardId, input);
  }

  @Get('cards/:cardId')
  read(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
  ): Promise<CardDetail> {
    return this.reads.read(session.userId, cardId);
  }

  @Get('cards/:cardId/changes')
  changes(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Query({ schema: historyPageQuerySchema }) query: PageQuery,
  ): Promise<Page<CardHistoryItem>> {
    return this.history.page(session.userId, cardId, query);
  }
}
