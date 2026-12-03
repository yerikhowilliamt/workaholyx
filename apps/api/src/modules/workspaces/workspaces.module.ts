import { Module } from '@nestjs/common';
import { OrganizationWorkspacesController, WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

/** Workspaces and boards (System Design §4.1, workspace and board). */
@Module({
  controllers: [OrganizationWorkspacesController, WorkspacesController],
  providers: [WorkspacesService],
})
export class WorkspacesModule {}
