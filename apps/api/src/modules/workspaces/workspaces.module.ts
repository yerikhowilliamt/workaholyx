import { Module } from '@nestjs/common';
import { BoardSummaryService } from './board-summary.service';
import { BoardsController, WorkspaceBoardsController } from './boards.controller';
import { BoardsService } from './boards.service';
import { OrganizationWorkspacesController, WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

/** Workspaces and boards (System Design §4.1, workspace and board). */
@Module({
  controllers: [
    OrganizationWorkspacesController,
    WorkspacesController,
    WorkspaceBoardsController,
    BoardsController,
  ],
  providers: [WorkspacesService, BoardsService, BoardSummaryService],
})
export class WorkspacesModule {}
