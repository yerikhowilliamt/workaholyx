'use client';

import {
  type BoardColumn,
  type BoardSummary,
  boardSummarySchema,
  type CurrentUser,
  type WorkspaceDetail,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { Archive } from 'lucide-react';
import { createContext, type ReactNode, useContext } from 'react';
import { Columns } from '../../../../../components/board/columns';
import { PageHeading } from '../../../../../components/page-heading';
import { Scope, ScopeAddress } from '../../../../../components/scope';
import { Alert } from '../../../../../components/ui/alert';
import { momentText, urgency } from '../../../../../lib/deadline';
import { useServerNow } from '../../../../../lib/server-clock';
import { boardKey, ownsBoards } from '../../../workspaces/board-list';
import { workspaceKey } from '../../../workspaces/workspace-list';

/** One snapshot of the board: its columns are all that the API sends, the cancelled cards too. */
interface Shown extends BoardSummary {
  readonly user: CurrentUser;
  /** An effective Workspace Owner. It decides what is offered; the API decides what is done. */
  readonly isWorkspaceOwner: boolean;
  /** The server's time, the same moment for every card. */
  readonly now: Date;
}

const ShownContext = createContext<Shown | null>(null);

/**
 * The board of the address and the person, for everything inside the board's layout. Nothing else
 * there reads `GET /boards/:id`: two reads could show two states of one board.
 */
export function useBoard(): Shown {
  const shown = useContext(ShownContext);
  if (shown === null) throw new Error('useBoard() is for the pages of a board.');
  return shown;
}

/** Reads the board, then its workspace, which alone says what the person's role in it is. */
export function BoardPage({ children }: { children: ReactNode }) {
  return (
    <ScopeAddress param="boardId">
      {(user, id) => (
        // `workspace` also for the board: access to a board is access to its workspace.
        <Scope
          kind="workspace"
          queryKey={boardKey(user, id)}
          path={`/boards/${id}`}
          schema={boardSummarySchema}
        >
          {(summary, failure) => (
            <Scope
              kind="workspace"
              queryKey={workspaceKey(user, summary.board.workspaceId)}
              path={`/workspaces/${summary.board.workspaceId}`}
              schema={workspaceDetailSchema}
            >
              {(workspace, workspaceFailure) => (
                <ShownBoard
                  user={user}
                  summary={summary}
                  workspace={workspace}
                  failure={failure === false ? workspaceFailure : failure}
                >
                  {children}
                </ShownBoard>
              )}
            </Scope>
          )}
        </Scope>
      )}
    </ScopeAddress>
  );
}

function ShownBoard({
  user,
  summary,
  workspace,
  failure,
  children,
}: {
  user: CurrentUser;
  summary: BoardSummary;
  workspace: WorkspaceDetail;
  failure: ReactNode;
  children: ReactNode;
}) {
  const now = useServerNow();
  // Cancelled cards show under a filter only (FR-26).
  const columns = summary.columns.filter(({ status }) => status !== 'CANCELLED');
  return (
    // The app layout gives a page with this mark the whole width.
    <div data-board className="flex flex-col gap-6">
      <header className="flex flex-col gap-2.5 text-center">
        <PageHeading className="text-display-lg wrap-anywhere">{summary.board.name}</PageHeading>
        <p className="text-label text-muted-foreground tabular-nums">
          {metaText(summary.workspace, columns, now)}
        </p>
      </header>
      {summary.board.status === 'ARCHIVED' && (
        <Alert tone="info" icon={Archive} banner>
          Archived — read-only
        </Alert>
      )}
      {failure !== false && (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">{failure}</div>
      )}
      <Columns columns={columns} timeZone={summary.workspace.timezone} now={now} />
      <ShownContext value={{ ...summary, user, isWorkspaceOwner: ownsBoards(workspace), now }}>
        {children}
      </ShownContext>
    </div>
  );
}

/** For example "Review on · GMT+7 · 12 cards · 1 overdue", counted from the cards on the screen. */
function metaText(
  { reviewRequired, timezone }: BoardSummary['workspace'],
  columns: readonly BoardColumn[],
  now: Date,
): string {
  const cards = columns.flatMap((column) => column.cards);
  const states = cards.map((card) => urgency(card, now));
  const overdue = states.filter((state) => state === 'overdue').length;
  const dueSoon = states.filter((state) => state === 'due-soon').length;
  return [
    `Review ${reviewRequired ? 'on' : 'off'}`,
    // The zone as the deadlines of the cards name it: the last word.
    momentText(now.toISOString(), timezone, now).split(' ').at(-1),
    `${String(cards.length)} ${cards.length === 1 ? 'card' : 'cards'}`,
    ...(overdue > 0 ? [`${String(overdue)} overdue`] : []),
    ...(dueSoon > 0 ? [`${String(dueSoon)} due within 24h`] : []),
  ].join(' · ');
}
