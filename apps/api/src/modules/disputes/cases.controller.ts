import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type CaseHandlerResult,
  type ClaimCaseRequest,
  claimCaseRequestSchema,
  type DisputeCase,
  idParamSchema,
  type TransferCaseRequest,
  transferCaseRequestSchema,
} from '@workaholyx/contracts';
import { RateLimit } from '../../common/http/rate-limit';
import { CARD_WRITE_LIMIT } from '../cards/cards.controller';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { CasesService } from './cases.service';

/**
 * Cases. Every route needs a verified session. A claim and a transfer share the card commands'
 * limit and answer their stored outcome, so a first request and its duplicate get the same status;
 * the read has no limit.
 */
@Controller()
export class CasesController {
  constructor(private readonly cases: CasesService) {}

  @Get('cases/:caseId')
  read(
    @CurrentUser() session: FoundSession,
    @Param('caseId', { schema: idParamSchema }) caseId: string,
  ): Promise<DisputeCase> {
    return this.cases.read(session.userId, caseId);
  }

  @Post('cases/:caseId/claim')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  claim(
    @CurrentUser() session: FoundSession,
    @Param('caseId', { schema: idParamSchema }) caseId: string,
    @Body({ schema: claimCaseRequestSchema }) input: ClaimCaseRequest,
  ): Promise<CaseHandlerResult> {
    return this.cases.claim(session.userId, caseId, input);
  }

  @Post('cases/:caseId/transfer')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  transfer(
    @CurrentUser() session: FoundSession,
    @Param('caseId', { schema: idParamSchema }) caseId: string,
    @Body({ schema: transferCaseRequestSchema }) input: TransferCaseRequest,
  ): Promise<CaseHandlerResult> {
    return this.cases.transfer(session.userId, caseId, input);
  }
}
