import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import {
  type AcceptInvitationRequest,
  acceptInvitationRequestSchema,
  type CreateInvitationRequest,
  createInvitationRequestSchema,
  idParamSchema,
  type Invitation,
  type InvitationAcceptance,
  type PageQuery,
  pageQuerySchema,
} from '@workaholyx/contracts';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { type IssuedInvitation, InvitationsService } from './invitations.service';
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

/**
 * One counter per account for invitation acceptance, at organization and at workspace scope.
 * Every such route uses this object; the same name with other values stops the application.
 */
export const INVITATION_ACCEPT_LIMIT: RateLimitOptions = {
  name: 'invitations.accept',
  by: 'account',
  limit: 20,
  windowSeconds: 600,
};

interface StatusTarget {
  status(code: number): unknown;
}

/** The issued invitation; 200 instead of 201 when it is the pending one that already existed. */
function issued({ invitation, created }: IssuedInvitation, response: StatusTarget): Invitation {
  if (!created) response.status(200);
  return invitation;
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
    return issued(
      await this.invitations.issue(session.userId, { organizationId }, input),
      response,
    );
  }

  /** The organization's pending invitations, its workspace invitations included. */
  @Get()
  list(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<InvitationsService['list']> {
    return this.invitations.list(session.userId, { organizationId }, query);
  }

  @Post(':invitationId/cancel')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  cancel(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Param('invitationId', { schema: idParamSchema }) invitationId: string,
  ): Promise<Invitation> {
    return this.invitations.cancel(session.userId, { organizationId }, invitationId);
  }

  @Post(':invitationId/resend')
  @RateLimit(INVITATION_SEND_LIMIT)
  resend(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Param('invitationId', { schema: idParamSchema }) invitationId: string,
  ): Promise<Invitation> {
    return this.invitations.resend(session.userId, { organizationId }, invitationId);
  }
}

/**
 * Workspace invitations: issue, list, cancel, resend, for an effective Workspace Owner or an
 * active Organization Owner (FR-07). The same limits as at organization scope (one counter each).
 */
@Controller('workspaces/:workspaceId/invitations')
export class WorkspaceInvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  /** 201 with a new invitation, or 200 with the pending one that already exists (D-19). */
  @Post()
  @RateLimit(INVITATION_SEND_LIMIT)
  async issue(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Body({ schema: createInvitationRequestSchema }) input: CreateInvitationRequest,
    @Res({ passthrough: true }) response: StatusTarget,
  ): Promise<Invitation> {
    return issued(await this.invitations.issue(session.userId, { workspaceId }, input), response);
  }

  @Get()
  list(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<InvitationsService['list']> {
    return this.invitations.list(session.userId, { workspaceId }, query);
  }

  @Post(':invitationId/cancel')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  cancel(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Param('invitationId', { schema: idParamSchema }) invitationId: string,
  ): Promise<Invitation> {
    return this.invitations.cancel(session.userId, { workspaceId }, invitationId);
  }

  @Post(':invitationId/resend')
  @RateLimit(INVITATION_SEND_LIMIT)
  resend(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Param('invitationId', { schema: idParamSchema }) invitationId: string,
  ): Promise<Invitation> {
    return this.invitations.resend(session.userId, { workspaceId }, invitationId);
  }
}

/**
 * The invited person's routes: accept by the emailed token, and list the pending invitations of
 * the caller's own address. Neither names an organization: the token or the address decides it.
 */
@Controller()
export class InvitationAcceptanceController {
  constructor(private readonly invitations: InvitationsService) {}

  @Post('invitations/accept')
  @HttpCode(200)
  @RateLimit(INVITATION_ACCEPT_LIMIT)
  accept(
    @CurrentUser() session: FoundSession,
    @Body({ schema: acceptInvitationRequestSchema }) input: AcceptInvitationRequest,
  ): Promise<InvitationAcceptance> {
    return this.invitations.accept(session.userId, input);
  }

  @Get('me/invitations')
  listMine(
    @CurrentUser() session: FoundSession,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<InvitationsService['listMine']> {
    return this.invitations.listMine(session.userId, query);
  }
}
