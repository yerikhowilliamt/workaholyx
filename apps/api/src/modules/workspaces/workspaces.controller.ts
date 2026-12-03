import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import {
  type CreateWorkspaceRequest,
  createWorkspaceRequestSchema,
  idParamSchema,
  type PageQuery,
  pageQuerySchema,
  type WorkspaceDetail,
} from '@workaholyx/contracts';
import { RateLimit } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { WorkspacesService } from './workspaces.service';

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
  constructor(private readonly workspaces: WorkspacesService) {}

  @Get(':workspaceId')
  read(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
  ): Promise<WorkspaceDetail> {
    return this.workspaces.read(session.userId, workspaceId);
  }
}
