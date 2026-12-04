import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type CardCommandResult,
  type CardDetail,
  type CreateCardRequest,
  createCardRequestSchema,
  idParamSchema,
} from '@workaholyx/contracts';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { CardCommandsService } from './card-commands.service';
import { CardReadsService } from './card-reads.service';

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
 * Cards. Every route needs a verified session. A command answers 200 with its stored outcome,
 * so a first request and its duplicate get the same status.
 */
@Controller()
export class CardsController {
  constructor(
    private readonly commands: CardCommandsService,
    private readonly reads: CardReadsService,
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

  @Get('cards/:cardId')
  read(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
  ): Promise<CardDetail> {
    return this.reads.read(session.userId, cardId);
  }
}
