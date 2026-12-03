import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  type CreateOrganizationRequest,
  createOrganizationRequestSchema,
  idParamSchema,
  type Organization,
  type PageQuery,
  pageQuerySchema,
  type UpdateOrganizationRequest,
  updateOrganizationRequestSchema,
} from '@workaholyx/contracts';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { OrganizationsService } from './organizations.service';

/**
 * One counter per account for every governance write that has no limit of its own: all but
 * organization creation, invitation issue and resend, and invitation acceptance. Every such route
 * uses this object; the same name with other values stops the application from starting.
 */
export const GOVERNANCE_WRITE_LIMIT: RateLimitOptions = {
  name: 'governance.write',
  by: 'account',
  limit: 120,
  windowSeconds: 3600,
};

/** Organizations: create, list mine, read, update, list members. Every route needs a verified session. */
@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly organizations: OrganizationsService) {}

  @Post()
  @RateLimit({ name: 'organizations.create', by: 'account', limit: 10, windowSeconds: 3600 })
  create(
    @CurrentUser() session: FoundSession,
    @Body({ schema: createOrganizationRequestSchema }) input: CreateOrganizationRequest,
  ): Promise<Organization> {
    return this.organizations.create(session.userId, input);
  }

  @Get()
  listMine(
    @CurrentUser() session: FoundSession,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<OrganizationsService['listMine']> {
    return this.organizations.listMine(session.userId, query);
  }

  @Get(':organizationId')
  read(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
  ): Promise<Organization> {
    return this.organizations.read(session.userId, organizationId);
  }

  @Patch(':organizationId')
  @RateLimit(GOVERNANCE_WRITE_LIMIT)
  update(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Body({ schema: updateOrganizationRequestSchema }) input: UpdateOrganizationRequest,
  ): Promise<Organization> {
    return this.organizations.update(session.userId, organizationId, input);
  }

  @Get(':organizationId/members')
  listMembers(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<OrganizationsService['listMembers']> {
    return this.organizations.listMembers(session.userId, organizationId, query);
  }
}
