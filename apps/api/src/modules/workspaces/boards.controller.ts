import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  type Board,
  type BoardPreference,
  type BoardRevision,
  type BoardSummary,
  type CreateBoardRequest,
  createBoardRequestSchema,
  idParamSchema,
  type PageQuery,
  pageQuerySchema,
  type UpdateBoardPreferenceRequest,
  updateBoardPreferenceRequestSchema,
  type UpdateBoardRequest,
  updateBoardRequestSchema,
} from '@workaholyx/contracts';
import { RateLimit } from '../../common/http/rate-limit';
import { CurrentUser } from '../identity/session.guard';
import type { FoundSession } from '../identity/sessions';
import { BoardSummaryService } from './board-summary.service';
import { BoardsService } from './boards.service';
import { WORKSPACE_WRITE_LIMIT } from './workspaces.controller';

/** Boards of a workspace: create and list. Every route needs a verified session. */
@Controller('workspaces/:workspaceId/boards')
export class WorkspaceBoardsController {
  constructor(private readonly boards: BoardsService) {}

  @Post()
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  create(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Body({ schema: createBoardRequestSchema }) input: CreateBoardRequest,
  ): Promise<Board> {
    return this.boards.create(session.userId, workspaceId, input);
  }

  @Get()
  list(
    @CurrentUser() session: FoundSession,
    @Param('workspaceId', { schema: idParamSchema }) workspaceId: string,
    @Query({ schema: pageQuerySchema }) query: PageQuery,
  ): ReturnType<BoardsService['list']> {
    return this.boards.list(session.userId, workspaceId, query);
  }
}

/**
 * A board addressed by its ID; its workspace and organization come from the stored rows. The
 * summary and the revision probe are reads and have no rate limit; the preference, archive and
 * restore share `workspace.write`.
 */
@Controller('boards')
export class BoardsController {
  constructor(
    private readonly boards: BoardsService,
    private readonly summaries: BoardSummaryService,
  ) {}

  @Get(':boardId')
  read(
    @CurrentUser() session: FoundSession,
    @Param('boardId', { schema: idParamSchema }) boardId: string,
  ): Promise<BoardSummary> {
    return this.summaries.read(session.userId, boardId);
  }

  /** The revision probe: a read, so no rate limit. */
  @Get(':boardId/revision')
  revision(
    @CurrentUser() session: FoundSession,
    @Param('boardId', { schema: idParamSchema }) boardId: string,
  ): Promise<BoardRevision> {
    return this.boards.revision(session.userId, boardId);
  }

  @Patch(':boardId')
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  update(
    @CurrentUser() session: FoundSession,
    @Param('boardId', { schema: idParamSchema }) boardId: string,
    @Body({ schema: updateBoardRequestSchema }) input: UpdateBoardRequest,
  ): Promise<Board> {
    return this.boards.update(session.userId, boardId, input);
  }

  /** Workspace Owners only; 409 `BOARD_NOT_ARCHIVABLE` while a card is not final (FR-34). */
  @Post(':boardId/archive')
  @HttpCode(200)
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  archive(
    @CurrentUser() session: FoundSession,
    @Param('boardId', { schema: idParamSchema }) boardId: string,
  ): Promise<Board> {
    return this.boards.archive(session.userId, boardId);
  }

  @Post(':boardId/restore')
  @HttpCode(200)
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  restore(
    @CurrentUser() session: FoundSession,
    @Param('boardId', { schema: idParamSchema }) boardId: string,
  ): Promise<Board> {
    return this.boards.restore(session.userId, boardId);
  }

  @Put(':boardId/preference')
  @RateLimit(WORKSPACE_WRITE_LIMIT)
  setPreference(
    @CurrentUser() session: FoundSession,
    @Param('boardId', { schema: idParamSchema }) boardId: string,
    @Body({ schema: updateBoardPreferenceRequestSchema }) input: UpdateBoardPreferenceRequest,
  ): Promise<BoardPreference> {
    return this.boards.setPreference(session.userId, boardId, input);
  }
}
