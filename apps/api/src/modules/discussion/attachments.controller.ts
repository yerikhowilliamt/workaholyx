import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  type CardCommandResult,
  type DisputeRecordedResult,
  type FinalizeAttachmentRequest,
  finalizeAttachmentRequestSchema,
  type FinalizeAttachmentResult,
  idParamSchema,
  type RemoveAttachmentRequest,
  removeAttachmentRequestSchema,
  type UploadAttemptQuery,
  uploadAttemptQuerySchema,
  type UploadAttemptResult,
} from '@workaholyx/contracts';
import type { Recorded } from '../../common/http/envelope.interceptor';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { CARD_WRITE_LIMIT } from '../cards/cards.controller';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { AttachmentDownloadService } from './attachment-download.service';
import { AttachmentsService } from './attachments.service';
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

/**
 * Downloads per account (a security setting, not a System Design §6.2 value): a download is a
 * transfer the instance pays for, so it is limited where other reads are not.
 */
export const ATTACHMENT_DOWNLOAD_LIMIT: RateLimitOptions = {
  name: 'attachment.download',
  by: 'account',
  limit: 600,
  windowSeconds: 3600,
};

/**
 * Attachments (FR-22). Every route needs a verified session. A finalization and a removal answer
 * their stored outcome (200 for an applied one, the refusal's own status for a stored refusal)
 * and share `card.write` with the card commands.
 */
@Controller()
export class AttachmentsController {
  constructor(
    private readonly uploads: UploadAttemptsService,
    private readonly attachments: AttachmentsService,
    private readonly downloads: AttachmentDownloadService,
  ) {}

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

  /** Registers the caller's stored upload attempt as a file of the card. */
  @Post('cards/:cardId/attachments')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  finalize(
    @CurrentUser() session: FoundSession,
    @Param('cardId', { schema: idParamSchema }) cardId: string,
    @Body({ schema: finalizeAttachmentRequestSchema }) input: FinalizeAttachmentRequest,
  ): Promise<FinalizeAttachmentResult | Recorded<DisputeRecordedResult>> {
    return this.attachments.finalize(session.userId, cardId, input);
  }

  /** Removes the file from the card; the object stays in storage. */
  @Post('attachments/:attachmentId/remove')
  @HttpCode(200)
  @RateLimit(CARD_WRITE_LIMIT)
  remove(
    @CurrentUser() session: FoundSession,
    @Param('attachmentId', { schema: idParamSchema }) attachmentId: string,
    @Body({ schema: removeAttachmentRequestSchema }) input: RemoveAttachmentRequest,
  ): Promise<CardCommandResult | Recorded<DisputeRecordedResult>> {
    return this.attachments.remove(session.userId, attachmentId, input);
  }

  /** The file's bytes, or one range of them, outside the envelope; refusals answer in it. */
  @Get('attachments/:attachmentId/content')
  @RateLimit(ATTACHMENT_DOWNLOAD_LIMIT)
  download(
    @CurrentUser() session: FoundSession,
    @Param('attachmentId', { schema: idParamSchema }) attachmentId: string,
    @Headers('range') range: string | undefined,
    @Res() res: ServerResponse,
  ): Promise<void> {
    return this.downloads.send(session.userId, attachmentId, range, res);
  }
}
