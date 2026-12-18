import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { BoardSummaryService } from './board-summary.service';
import { BoardsController, WorkspaceBoardsController } from './boards.controller';
import { BoardsService } from './boards.service';
import { DeletionRecordsService } from './deletion-records.service';
import { OrganizationWorkspacesController, WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

/** Workspaces and boards (System Design §4.1, workspace and board). */
@Module({
  imports: [RealtimeModule],
  controllers: [
    OrganizationWorkspacesController,
    WorkspacesController,
    WorkspaceBoardsController,
    BoardsController,
  ],
  providers: [WorkspacesService, BoardsService, BoardSummaryService, DeletionRecordsService],
})
export class WorkspacesModule {}
