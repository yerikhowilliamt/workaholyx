import { Controller, HttpCode, Param, Post } from '@nestjs/common';
import { type AdministeredMember, idParamSchema } from '@workaholyx/contracts';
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
