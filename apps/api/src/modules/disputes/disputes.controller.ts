import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import {
  type DisputeRecordedResult,
  idParamSchema,
  type ManualDisputeRequest,
  manualDisputeRequestSchema,
} from '@workaholyx/contracts';
import type { Recorded } from '../../common/http/envelope.interceptor';
import { RateLimit } from '../../common/http/rate-limit';
import { CARD_WRITE_LIMIT } from '../cards/cards.controller';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { ManualDisputesService } from './manual-disputes.service';

/**
 * Disputes. Every route needs a verified session. A manual dispute shares the card commands'
 * limit, and answers 200 with code `DISPUTE_RECORDED` the first time and for a duplicate alike.
 */
@Controller()
export class DisputesController {
  constructor(private readonly manual: ManualDisputesService) {}

  @Post('cards/:cardId/disputes')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  submit(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: manualDisputeRequestSchema }) input: ManualDisputeRequest,
  ): Promise<Recorded<DisputeRecordedResult>> {
    return this.manual.submit(session.userId, cardId, input);
  }
}
