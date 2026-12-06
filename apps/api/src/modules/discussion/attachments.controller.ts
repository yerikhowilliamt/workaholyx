import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import {
  idParamSchema,
  type UploadAttemptQuery,
  uploadAttemptQuerySchema,
  type UploadAttemptResult,
} from '@workaholyx/contracts';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { UploadAttemptsService } from './upload-attempts.service';

/**
 * Upload attempts per account (a security setting, not a System Design §6.2 value): at most
 * 600 MB an hour at the largest file. Counted before the card is read, so a refused attempt
 * counts too.
 */
export const ATTACHMENT_UPLOAD_LIMIT: RateLimitOptions = {
  name: 'attachment.upload',
  by: 'account',
  limit: 60,
  windowSeconds: 3600,
};

/** Attachments (FR-22). Every route needs a verified session. */
@Controller()
export class AttachmentsController {
  constructor(private readonly uploads: UploadAttemptsService) {}

  /** The file's raw bytes as the body, its name in the query; answers the stored attempt. */
  @Post('cards/:cardId/upload-attempts')
  @HttpCode(200)
  @RateLimit(ATTACHMENT_UPLOAD_LIMIT)
  uploadAttempt(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Query({ schema: uploadAttemptQuerySchema }) query: UploadAttemptQuery,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<UploadAttemptResult> {
    return this.uploads.attempt(session.userId, cardId, query.filename, req, res);
  }
}
