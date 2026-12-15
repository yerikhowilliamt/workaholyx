import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  type CaseHandlerResult,
  type ClaimCaseRequest,
  claimCaseRequestSchema,
  type CasePreview,
  type CaseResolutionResult,
  type DisputeCase,
  idParamSchema,
  type PreviewCaseRequest,
  previewCaseRequestSchema,
  type ResolveCaseRequest,
  resolveCaseRequestSchema,
  type TransferCaseRequest,
  transferCaseRequestSchema,
} from '@workaholyx/contracts';
import { RateLimit } from '../../common/http/rate-limit';
import { CARD_WRITE_LIMIT } from '../cards/cards.controller';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { CasesService } from './cases.service';
import { ResolutionService } from './resolution.service';

/**
 * Cases. Every route needs a verified session. A claim, a transfer and a decision share the card
 * commands' limit and answer their stored outcome, so a first request and its duplicate get the
 * same status; the read and the preview write nothing and have no limit.
 */
@Controller()
export class CasesController {
  constructor(
    private readonly cases: CasesService,
    private readonly resolution: ResolutionService,
  ) {}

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

  @Post('cases/:caseId/preview')
  @HttpCode(200)
  preview(
    @CurrentUser() session: FoundSession,
    @Param('caseId', { schema: idParamSchema }) caseId: string,
    @Body({ schema: previewCaseRequestSchema }) input: PreviewCaseRequest,
  ): Promise<CasePreview> {
    return this.resolution.preview(session.userId, caseId, input);
  }

  @Post('cases/:caseId/resolve')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  resolve(
    @CurrentUser() session: FoundSession,
    @Param('caseId', { schema: idParamSchema }) caseId: string,
    @Body({ schema: resolveCaseRequestSchema }) input: ResolveCaseRequest,
  ): Promise<CaseResolutionResult> {
    return this.resolution.resolve(session.userId, caseId, input);
  }
}
