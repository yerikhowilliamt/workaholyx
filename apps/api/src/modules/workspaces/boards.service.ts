import { Injectable } from '@nestjs/common';
import type {
  Board,
  BoardPreference,
  BoardRevision,
  BoardStatus,
  CreateBoardRequest,
  PageQuery,
  UpdateBoardPreferenceRequest,
  UpdateBoardRequest,
} from '@workaholyx/contracts';
import { PrismaService } from '../../common/database/prisma.service';
import { runInTransaction, type TransactionContext } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { Prisma } from '../../generated/prisma/client';
import {
  clockAfterLocks,
  findWorkspace,
  type PolicyDb,
  requireWorkspaceMember,
  requireWorkspaceOwner,
  type WorkspaceRef,
} from '../organizations/access';
import { type Page, toPage } from '../organizations/organizations.service';
import { boardSignals, RealtimePublisher } from '../realtime/realtime-publisher';

// Boards (PRD FR-13, FR-41). Each write logs one line with a fixed event, an outcome code and
// IDs: never a name or a description.

type BoardEvent =
  'board.create' | 'board.update' | 'board.preference' | 'board.archive' | 'board.restore';

/** The IDs a log line carries; filled in as the write learns them. */
interface LogTarget {
  organizationId?: string;
  workspaceId?: string;
  boardId?: string;
}

export interface BoardRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly description: string | null;
  readonly status: BoardStatus;
  readonly archivedAt: Date | null;
  readonly boardRevision: bigint;
}

/** The boards matching `filter`, in ID order: UUIDv7, so creation order, and a single key. */
function boardRows(db: PolicyDb, filter: Prisma.Sql, limit: number): Promise<BoardRow[]> {
  return db.$queryRaw<BoardRow[]>`
    SELECT b.id, b.workspace_id AS "workspaceId", b.name, b.description,
           b.status::text AS status, b.archived_at AS "archivedAt",
           b.board_revision AS "boardRevision"
      FROM boards b
     WHERE ${filter}
     ORDER BY b.id
     LIMIT ${limit}`;
}

async function boardRow(db: PolicyDb, boardId: string): Promise<BoardRow> {
  const [row] = await boardRows(db, Prisma.sql`b.id = ${boardId}::uuid`, 1);
  if (row === undefined) throw new Error('The board was not read back.');
  return row;
}

export function toBoard(row: BoardRow): Board {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    status: row.status,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    // A revision beyond 2^53 would take more summary changes than the product will ever see.
    boardRevision: Number(row.boardRevision),
  };
}

/** The workspace, unlocked, only to learn which rows to lock; 404 NOT_FOUND when unknown. */
async function workspaceOf(
  db: PolicyDb,
  workspaceId: string,
  target: LogTarget,
): Promise<WorkspaceRef> {
  const workspace = await findWorkspace(db, workspaceId);
  if (workspace === null) throw new ApiException('NOT_FOUND');
  target.organizationId = workspace.organizationId;
  target.workspaceId = workspace.id;
  return workspace;
}

/**
 * The lock chain of a Workspace Owner's board write (System Design §4.8.3 "Board create,
 * metadata"): the organization row FOR SHARE, then the workspace row FOR SHARE, so owners write
 * several boards at once while a settings change waits for them; then the caller's authority,
 * read under those locks.
 */
async function lockForBoardWrite(
  { tx, lockRows }: TransactionContext,
  workspace: WorkspaceRef,
  userId: string,
): Promise<void> {
  await lockRows('organization', 'organizations', [workspace.organizationId], 'SHARE');
  await lockRows('workspace', 'workspaces', [workspace.id], 'SHARE');
  await requireWorkspaceOwner(tx, workspace, userId);
}

/**
 * The chain of a Workspace Owner's write to one board (System Design §4.8.3 "Board create,
 * metadata, archive, restore"): the organization and workspace rows FOR SHARE, the caller's
 * authority under them, then the board row FOR UPDATE. Authority comes before the board's state,
 * so a caller without it never learns that the board is archived. Returns the workspace and the
 * board as it stands under its lock; 404 NOT_FOUND for an unknown board.
 */
async function lockedBoard(
  context: TransactionContext,
  userId: string,
  boardId: string,
  target: LogTarget,
): Promise<{ workspace: WorkspaceRef; board: BoardRow }> {
  const { tx, lockRows } = context;
  const [found] = await tx.$queryRaw<{ workspaceId: string }[]>`
    SELECT workspace_id AS "workspaceId" FROM boards WHERE id = ${boardId}::uuid`;
  if (found === undefined) throw new ApiException('NOT_FOUND');
  const workspace = await workspaceOf(tx, found.workspaceId, target);
  await lockForBoardWrite(context, workspace, userId);
  await lockRows('board', 'boards', [boardId], 'UPDATE');
  return { workspace, board: await boardRow(tx, boardId) };
}

/**
 * How many cards of the board stop it from being archived (FR-34, AC-22, ERD Q-07): a card with no
 * outcome change (a CHECK ties `outcome_change_id` to DONE and CANCELLED, so that is every card
 * not finished), one whose outcome change is still OPEN or UNDER_CASE (an OPEN change with a closed
 * window but no finalizer run yet, or with an unverified anchor, is still OPEN: V-16), one with an
 * open case, and one with an active deletion request. FINAL needs a verified anchor by a CHECK; a
 * resolution change has no window and no finality of its own.
 */
async function cardsBlockingArchive(tx: PolicyDb, boardId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ blocking: number }[]>`
    SELECT count(*)::integer AS blocking
      FROM cards c
      LEFT JOIN card_changes oc ON oc.id = c.outcome_change_id
     WHERE c.board_id = ${boardId}::uuid
       AND (oc.id IS NULL
            OR NOT (oc.finality IN ('FINAL', 'RESOLVED') OR oc.change_type = 'RESOLUTION_APPLIED')
            OR EXISTS (SELECT 1 FROM dispute_cases d WHERE d.card_id = c.id AND d.status = 'OPEN')
            OR EXISTS (SELECT 1 FROM card_deletion_requests r
                        WHERE r.card_id = c.id AND r.status IN ('PENDING', 'PURGE_AUTHORIZED')))`;
  return row?.blocking ?? 0;
}

@Injectable()
export class BoardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: ApiLogger,
    private readonly publisher: RealtimePublisher,
  ) {}

  /**
   * Creates an ACTIVE board at revision 0 in the workspace, for an effective Workspace Owner
   * (FR-13). An Organization Owner without that role gets 403 (AC-04, AC-36); a pending
   * workspace has no Workspace Owner yet, so nobody creates a board in it.
   */
  create(userId: string, workspaceId: string, input: CreateBoardRequest): Promise<Board> {
    return this.logged('board.create', userId, { workspaceId }, async (context, target) => {
      const { tx } = context;
      const workspace = await workspaceOf(tx, workspaceId, target);
      await lockForBoardWrite(context, workspace, userId);
      const boardId = uuidv7();
      target.boardId = boardId;
      const at = await clockAfterLocks(tx);
      await tx.$executeRaw`
        INSERT INTO boards (id, workspace_id, name, description, status, created_by_user_id,
                            created_at, updated_at)
        VALUES (${boardId}::uuid, ${workspace.id}::uuid, ${input.name},
                ${input.description ?? null}, 'ACTIVE', ${userId}::uuid, ${at}, ${at})`;
      // Nobody can hold the new board's room: the workspace's board list is what changed.
      context.afterCommit(() => {
        this.publisher.publish([{ scope: 'workspace', id: workspace.id, boardRevision: null }]);
      });
      return toBoard(await boardRow(tx, boardId));
    });
  }

  /**
   * A page of the workspace's boards, ACTIVE and ARCHIVED, for every reader of the workspace
   * (FR-10, FR-13). Takes no lock.
   */
  async list(userId: string, workspaceId: string, query: PageQuery): Promise<Page<Board>> {
    const workspace = await findWorkspace(this.prisma, workspaceId);
    if (workspace === null) throw new ApiException('NOT_FOUND');
    await requireWorkspaceMember(this.prisma, workspace, userId);
    const inWorkspace = Prisma.sql`b.workspace_id = ${workspace.id}::uuid`;
    let after = Prisma.sql`TRUE`;
    if (query.cursor !== undefined) {
      const found = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM boards b WHERE b.id = ${query.cursor}::uuid AND ${inWorkspace}`;
      if (found.length === 0) {
        throw new RequestValidationException([
          { code: 'VALIDATION_ERROR', field: 'query.cursor', message: 'Unknown cursor' },
        ]);
      }
      after = Prisma.sql`b.id > ${query.cursor}::uuid`;
    }
    const rows = await boardRows(
      this.prisma,
      Prisma.sql`${inWorkspace} AND ${after}`,
      query.limit + 1,
    );
    return toPage(rows, query.limit, (row) => row.id, toBoard);
  }

  /**
   * Changes the board's name or description, for an effective Workspace Owner of its workspace
   * (FR-41). The board is addressed by its ID alone; its workspace and organization come from the
   * stored rows. Authority is decided before the board's state, so a caller without it never
   * learns that the board is archived: then 409 BOARD_ARCHIVED, read under the board row lock
   * that archive takes too. Moves no `boardRevision`: the summary is invalidated by realtime
   * (System Design §4.8.3). A request that changes no value writes nothing.
   */
  update(userId: string, boardId: string, input: UpdateBoardRequest): Promise<Board> {
    return this.logged('board.update', userId, { boardId }, async (context, target) => {
      const { tx, lockRows } = context;
      const [found] = await tx.$queryRaw<{ workspaceId: string }[]>`
        SELECT workspace_id AS "workspaceId" FROM boards WHERE id = ${boardId}::uuid`;
      if (found === undefined) throw new ApiException('NOT_FOUND');
      const workspace = await workspaceOf(tx, found.workspaceId, target);
      await lockForBoardWrite(context, workspace, userId);
      await lockRows('board', 'boards', [boardId], 'UPDATE');
      const current = await boardRow(tx, boardId);
      if (current.status === 'ARCHIVED') throw new ApiException('BOARD_ARCHIVED');
      const name = input.name ?? current.name;
      const description = input.description === undefined ? current.description : input.description;
      const at = await clockAfterLocks(tx);
      const changed = await tx.$executeRaw`
        UPDATE boards SET name = ${name}, description = ${description}, updated_at = ${at}
         WHERE id = ${boardId}::uuid
           AND (name, description) IS DISTINCT FROM (${name}::text, ${description}::text)`;
      // A request that changes nothing sends nothing: there is nothing to refetch.
      if (changed > 0) {
        // The workspace's board list shows the name too.
        const signals = [
          ...(await boardSignals(tx, boardId)),
          { scope: 'workspace' as const, id: workspace.id, boardRevision: null },
        ];
        context.afterCommit(() => {
          this.publisher.publish(signals);
        });
      }
      return toBoard(await boardRow(tx, boardId));
    });
  }

  /**
   * Stores the caller's own sort mode on the board, for every reader of its workspace (FR-39),
   * on an ARCHIVED board too: it is a view setting, not a change of the board. Locks only the
   * organization row FOR SHARE (System Design §4.8.3 "Personal board preference") and reads the
   * caller's authority under it. Never touches `columnPosition` or `boardRevision`. The first
   * request stores a row, MANUAL included; a request equal to the stored mode writes nothing.
   */
  setPreference(
    userId: string,
    boardId: string,
    input: UpdateBoardPreferenceRequest,
  ): Promise<BoardPreference> {
    return this.logged(
      'board.preference',
      userId,
      { boardId },
      async ({ tx, lockRows }, target) => {
        const [found] = await tx.$queryRaw<{ workspaceId: string }[]>`
          SELECT workspace_id AS "workspaceId" FROM boards WHERE id = ${boardId}::uuid`;
        if (found === undefined) throw new ApiException('NOT_FOUND');
        const workspace = await workspaceOf(tx, found.workspaceId, target);
        await lockRows('organization', 'organizations', [workspace.organizationId], 'SHARE');
        await requireWorkspaceMember(tx, workspace, userId);
        const at = await clockAfterLocks(tx);
        await tx.$executeRaw`
          INSERT INTO user_board_preferences (user_id, board_id, sort_mode, created_at, updated_at)
          VALUES (${userId}::uuid, ${boardId}::uuid, ${input.sortMode}::board_sort_mode, ${at}, ${at})
          ON CONFLICT (user_id, board_id) DO UPDATE
             SET sort_mode = EXCLUDED.sort_mode, updated_at = EXCLUDED.updated_at
           WHERE user_board_preferences.sort_mode IS DISTINCT FROM EXCLUDED.sort_mode`;
        return { sortMode: input.sortMode };
      },
    );
  }

  /**
   * Archives the board, for an effective Workspace Owner (FR-34). The eligibility is read under
   * the board row FOR UPDATE and every card of the board FOR SHARE, so a finalizer or an intake
   * on a card waits for the archive, or the archive sees what it committed (V-05, V-16): 409
   * BOARD_NOT_ARCHIVABLE while any card is not final. An empty board can be archived. Advances
   * `boardRevision`: the summary changes.
   */
  archive(userId: string, boardId: string): Promise<Board> {
    return this.logged('board.archive', userId, { boardId }, async (context, target) => {
      const { tx, lockRows } = context;
      const { workspace, board } = await lockedBoard(context, userId, boardId, target);
      if (board.status === 'ARCHIVED') throw new ApiException('BOARD_ARCHIVED');
      // Read under the board lock: a card cannot be added or moved in between.
      const cards = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM cards WHERE board_id = ${boardId}::uuid`;
      if (cards.length > 0) {
        await lockRows(
          'card',
          'cards',
          cards.map(({ id }) => id),
          'SHARE',
        );
      }
      if ((await cardsBlockingArchive(tx, boardId)) > 0) {
        throw new ApiException('BOARD_NOT_ARCHIVABLE');
      }
      const at = await clockAfterLocks(tx);
      await tx.$executeRaw`
        UPDATE boards
           SET status = 'ARCHIVED', archived_at = ${at}, archived_by_user_id = ${userId}::uuid,
               board_revision = board_revision + 1, updated_at = ${at}
         WHERE id = ${boardId}::uuid`;
      await this.signalAfterCommit(context, boardId, workspace.id);
      return toBoard(await boardRow(tx, boardId));
    });
  }

  /**
   * Makes an ARCHIVED board active again, for an effective Workspace Owner (FR-34). Reopens no
   * card and takes no card lock: nothing about a card changes. 409 BOARD_NOT_ARCHIVED for an
   * active board.
   */
  restore(userId: string, boardId: string): Promise<Board> {
    return this.logged('board.restore', userId, { boardId }, async (context, target) => {
      const { tx } = context;
      const { workspace, board } = await lockedBoard(context, userId, boardId, target);
      if (board.status !== 'ARCHIVED') throw new ApiException('BOARD_NOT_ARCHIVED');
      const at = await clockAfterLocks(tx);
      await tx.$executeRaw`
        UPDATE boards
           SET status = 'ACTIVE', archived_at = NULL, archived_by_user_id = NULL,
               board_revision = board_revision + 1, updated_at = ${at}
         WHERE id = ${boardId}::uuid`;
      await this.signalAfterCommit(context, boardId, workspace.id);
      return toBoard(await boardRow(tx, boardId));
    });
  }

  /** The board room refetches its summary, and the workspace's board list shows the state. */
  private async signalAfterCommit(
    { tx, afterCommit }: TransactionContext,
    boardId: string,
    workspaceId: string,
  ): Promise<void> {
    const signals = [
      ...(await boardSignals(tx, boardId)),
      { scope: 'workspace' as const, id: workspaceId, boardRevision: null },
    ];
    afterCommit(() => {
      this.publisher.publish(signals);
    });
  }

  /**
   * The board's current revision for a reader of its workspace, with the answers of
   * `GET /boards/:boardId` and no lock (ADR-0006: the probe that repairs a change that advanced the revision with no signal, or a signal that was lost).
   */
  async revision(userId: string, boardId: string): Promise<BoardRevision> {
    const [row] = await this.prisma.$queryRaw<{ workspaceId: string; boardRevision: bigint }[]>`
      SELECT workspace_id AS "workspaceId", board_revision AS "boardRevision"
        FROM boards WHERE id = ${boardId}::uuid`;
    if (row === undefined) throw new ApiException('NOT_FOUND');
    const workspace = await findWorkspace(this.prisma, row.workspaceId);
    if (workspace === null) throw new ApiException('NOT_FOUND');
    await requireWorkspaceMember(this.prisma, workspace, userId);
    return { boardId, boardRevision: Number(row.boardRevision) };
  }

  /** Runs one board write in a transaction and logs its outcome: OK, or the error code. */
  private async logged<T>(
    event: BoardEvent,
    userId: string,
    target: LogTarget,
    work: (context: TransactionContext, target: LogTarget) => Promise<T>,
  ): Promise<T> {
    let result: T;
    try {
      result = await runInTransaction(this.prisma, (context) => work(context, target), {
        label: event,
      });
    } catch (error: unknown) {
      if (error instanceof ApiException) this.log('warn', event, error.code, userId, target);
      throw error;
    }
    this.log('info', event, 'OK', userId, target);
    return result;
  }

  private log(
    level: 'info' | 'warn',
    event: BoardEvent,
    outcome: string,
    userId: string,
    target: LogTarget,
  ): void {
    this.logger.write(level, { event, outcome, userId, ...target }, 'Board action');
  }
}
