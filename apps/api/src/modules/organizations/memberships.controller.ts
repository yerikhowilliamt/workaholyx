import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  type AdministeredMember,
  type AdministeredWorkspaceMember,
  idParamSchema,
  type PageQuery,
  pageQuerySchema,
} from '@workaholyx/contracts';
import { RateLimit } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { MembershipsService } from './memberships.service';
import { GOVERNANCE_WRITE_LIMIT } from './organizations.controller';

/**
 * Organization membership administration: remove, deactivate and reactivate another member's
 * episode (an active OWNER), and leave (the member). The member is addressed by its episode ID.
 * Every route needs a verified session; none reads a body.
 */
@Controller('organizations/:organizationId')
export class MembershipsController {
  constructor(private readonly memberships: MembershipsService) {}

  @Post('members/:membershipId/remove')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  remove(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<AdministeredMember> {
    return this.memberships.remove(session.userId, organizationId, membershipId);
  }

  @Post('members/:membershipId/deactivate')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  deactivate(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<AdministeredMember> {
    return this.memberships.deactivate(session.userId, organizationId, membershipId);
  }

  @Post('members/:membershipId/reactivate')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  reactivate(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<AdministeredMember> {
    return this.memberships.reactivate(session.userId, organizationId, membershipId);
  }

  @Post('leave')
  @HttpCode(204)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  leave(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
  ): Promise<void> {
    return this.memberships.leave(session.userId, organizationId);
  }
}

/**
 * Workspace membership administration (FR-08, FR-09): the member list (an effective member or an
 * active Organization Owner, FR-10), remove, deactivate and reactivate another member's workspace
 * episode (an effective Workspace Owner or an active Organization Owner), and leave (the member).
 * The member is addressed by its workspace episode ID. Every route needs a verified session.
 */
@Controller('workspaces/:workspaceId')
export class WorkspaceMembershipsController {
  constructor(private readonly memberships: MembershipsService) {}

  @Get('members')
  list(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<MembershipsService['listWorkspaceMembers']> {
    return this.memberships.listWorkspaceMembers(session.userId, workspaceId, query);
  }

  @Post('members/:membershipId/remove')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  remove(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<AdministeredWorkspaceMember> {
    return this.memberships.removeFromWorkspace(session.userId, workspaceId, membershipId);
  }

  @Post('members/:membershipId/deactivate')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  deactivate(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<AdministeredWorkspaceMember> {
    return this.memberships.deactivateInWorkspace(session.userId, workspaceId, membershipId);
  }

  @Post('members/:membershipId/reactivate')
  @HttpCode(200)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  reactivate(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<AdministeredWorkspaceMember> {
    return this.memberships.reactivateInWorkspace(session.userId, workspaceId, membershipId);
  }

  @Post('leave')
  @HttpCode(204)
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  leave(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
  ): Promise<void> {
    return this.memberships.leaveWorkspace(session.userId, workspaceId);
  }
}
