import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import {
  type CreateInvitationRequest,
  createInvitationRequestSchema,
  idParamSchema,
  type Invitation,
  type PageQuery,
  pageQuerySchema,
} from '@workaholyx/contracts';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { InvitationsService } from './invitations.service';
import { GOVERNANCE_WRITE_LIMIT } from './organizations.controller';

/**
 * One counter per account for every invitation email a caller causes: issue and resend, at
 * organization and at workspace scope. Every such route uses this object.
 */
export const INVITATION_SEND_LIMIT: RateLimitOptions = {
  name: 'invitations.send',
  by: 'account',
  limit: 30,
  windowSeconds: 3600,
};

interface StatusTarget {
  status(code: number): unknown;
}

/** Organization invitations: issue, list, cancel, resend. Every route needs a verified session. */
@Controller('organizations/:organizationId/invitations')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  /** 201 with a new invitation, or 200 with the pending one that already exists (D-19). */
  @Post()
  @RateLimit(INVITATION_SEND_LIMIT)
  async issue(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Body({ schema: createInvitationRequestSchema }) input: CreateInvitationRequest,
    @Res({ passthrough: true }) response: StatusTarget,
  ): Promise<Invitation> {
    const { invitation, created } = await this.invitations.issue(
      session.userId,
      organizationId,
      input,
    );
    if (!created) response.status(200);
    return invitation;
  }

  @Get()
  list(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<InvitationsService['list']> {
    return this.invitations.list(session.userId, organizationId, query);
  }

  @Post(':invitationId/cancel')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  cancel(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Param('invitationId', { schema: idParamSchema }) invitationId: string,
  ): Promise<Invitation> {
    return this.invitations.cancel(session.userId, organizationId, invitationId);
  }

  @Post(':invitationId/resend')
  @RateLimit(INVITATION_SEND_LIMIT)
  resend(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Param('invitationId', { schema: idParamSchema }) invitationId: string,
  ): Promise<Invitation> {
    return this.invitations.resend(session.userId, organizationId, invitationId);
  }
}
