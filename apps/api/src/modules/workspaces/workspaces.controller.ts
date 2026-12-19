import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  type CreateWorkspaceRequest,
  createWorkspaceRequestSchema,
  type DeletionRecord,
  idParamSchema,
  type PageQuery,
  pageQuerySchema,
  type StatusLabels,
  type UpdateStatusLabelsRequest,
  type UpdateWorkspaceRequest,
  updateStatusLabelsRequestSchema,
  updateWorkspaceRequestSchema,
  type WorkspaceDetail,
  type WorkspaceMember,
} from '@workaholyx/contracts';
import { RateLimit, type RateLimitOptions } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import type { Page } from '../organizations/organizations.service';
import { DeletionRecordsService } from './deletion-records.service';
import { WorkspacesService } from './workspaces.service';

/**
 * One counter for every workspace and board write after creation (settings, labels, reviewer
 * eligibility, boards, the sort preference), apart from the governance budget, so board work
 * cannot use up the membership administration of the same account.
 */
export const WORKSPACE_WRITE_LIMIT: RateLimitOptions = {
  name: 'workspace.write',
  by: 'account',
  limit: 120,
  windowSeconds: 3600,
};

/** Workspaces of an organization: create and list. Every route needs a verified session. */
@Controller('organizations/:organizationId/workspaces')
export class OrganizationWorkspacesController {
  constructor(private readonly workspaces: WorkspacesService) {}

  @Post()
  @RateLimit({ name: 'workspaces.create', by: 'account', limit: 10, windowSeconds: 3600 })
  create(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Body({ schema: createWorkspaceRequestSchema }) input: CreateWorkspaceRequest,
  ): Promise<WorkspaceDetail> {
    return this.workspaces.create(session.userId, organizationId, input);
  }

  @Get()
  list(
    @CurrentUser() session: FoundSession,
    @Param('organizationId', { schema: idParamSchema }) organizationId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<WorkspacesService['list']> {
    return this.workspaces.list(session.userId, organizationId, query);
  }
}

/** A workspace addressed by its ID; its organization comes from the stored row. */
@Controller('workspaces')
export class WorkspacesController {
  constructor(
    private readonly workspaces: WorkspacesService,
    private readonly deletionRecords: DeletionRecordsService,
  ) {}

  @Get(':workspaceId')
  read(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
  ): Promise<WorkspaceDetail> {
    return this.workspaces.read(session.userId, workspaceId);
  }

  @Get(':workspaceId/deletion-records')
  listDeletionRecords(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): Promise<Page<DeletionRecord>> {
    return this.deletionRecords.page(session.userId, workspaceId, query);
  }

  @Patch(':workspaceId')
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  update(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Body({ schema: updateWorkspaceRequestSchema }) input: UpdateWorkspaceRequest,
  ): Promise<WorkspaceDetail> {
    return this.workspaces.update(session.userId, workspaceId, input);
  }

  @Patch(':workspaceId/status-labels')
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  updateLabels(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Body({ schema: updateStatusLabelsRequestSchema }) input: UpdateStatusLabelsRequest,
  ): Promise<StatusLabels> {
    return this.workspaces.updateLabels(session.userId, workspaceId, input);
  }

  @Post(':workspaceId/members/:membershipId/grant-reviewer')
  @HttpCode(200)
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  grantReviewer(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<WorkspaceMember> {
    return this.workspaces.grantReviewer(session.userId, workspaceId, membershipId);
  }

  @Post(':workspaceId/members/:membershipId/revoke-reviewer')
  @HttpCode(200)
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  revokeReviewer(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Param('membershipId', { schema: idParamSchema }) membershipId: string,
  ): Promise<WorkspaceMember> {
    return this.workspaces.revokeReviewer(session.userId, workspaceId, membershipId);
  }
}
