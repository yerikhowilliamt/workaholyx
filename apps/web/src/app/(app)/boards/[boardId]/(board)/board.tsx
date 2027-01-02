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
import { usePathname } from 'next/navigation';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ShownContext } from '../../../../../components/board/board-context';
import { CardDetail } from '../../../../../components/board/card-detail';
import { Columns } from '../../../../../components/board/columns';
import { Dock } from '../../../../../components/board/dock';
import { PageHeading } from '../../../../../components/page-heading';
import { Scope, ScopeAddress } from '../../../../../components/scope';
import { Alert } from '../../../../../components/ui/alert';
import { Sheet } from '../../../../../components/ui/sheet';
import { cn } from '../../../../../lib/cn';
import { momentText, urgency } from '../../../../../lib/deadline';
import { useServerNow } from '../../../../../lib/server-clock';
import { boardHref, boardKey, ownsBoards } from '../../../workspaces/board-list';
import { workspaceKey } from '../../../workspaces/workspace-list';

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
  const readOnly = summary.board.status === 'ARCHIVED';
  const { cardId, linkOf, close, giveFocusBack } = useOpenCard(summary.board.id, columns);
  // The last card stays in the panel while it slides away.
  const [shownId, setShownId] = useState(cardId);
  if (cardId !== null && cardId !== shownId) setShownId(cardId);
  return (
    <ShownContext
      value={{
        ...summary,
        user,
        isWorkspaceOwner: ownsBoards(workspace),
        labels: workspace.labels,
        now,
      }}
    >
      {/* The app layout gives a page with this mark the whole width. The room below is so that the
          dock hides no card. */}
      <div
        data-board
        className={cn('flex flex-col gap-6 pb-dock-room', cardId !== null && 'xl:pr-panel-room')}
      >
        <header className="flex flex-col gap-2.5 text-center short:flex-row short:items-center short:justify-between short:gap-4 short:text-left">
          <div className="flex min-w-0 flex-col gap-2.5">
            <PageHeading className="text-display-lg wrap-anywhere">
              {summary.board.name}
            </PageHeading>
            <p className="text-label text-muted-foreground tabular-nums">
              {metaText(summary.workspace, columns, now)}
            </p>
          </div>
          {/* Before the columns for the keyboard, wherever it stands. */}
          <Dock linkOf={linkOf} beside={cardId !== null} />
        </header>
        {readOnly && (
          <Alert tone="info" icon={Archive} banner>
            Archived — read-only
          </Alert>
        )}
        {failure !== false && (
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">{failure}</div>
        )}
        <Columns
          columns={columns}
          timeZone={summary.workspace.timezone}
          now={now}
          selected={cardId}
          linkOf={linkOf}
          readOnly={readOnly}
        />
        <Sheet open={cardId !== null} close={close} closed={giveFocusBack} closeLabel="Close card">
          {shownId !== null && <CardDetail key={shownId} cardId={shownId} close={close} />}
        </Sheet>
        {children}
      </div>
    </ShownContext>
  );
}

/** The card an address names, in the one case the board has IDs in; anything else stays as it is. */
const cardIn = (path: string) => /\/cards\/([^/]+)\/?$/.exec(path)?.[1]?.toLowerCase() ?? null;

/**
 * The card that is open is the one the address names, so Back, a reload and a sent link work. The
 * address is changed in the browser: no page is asked for.
 */
function useOpenCard(boardId: string, columns: readonly BoardColumn[]) {
  // Not `useParams()`: it keeps the segments of the page that was loaded.
  const cardId = cardIn(usePathname());
  const last = useRef<{ id: string; status?: BoardColumn['status'] | undefined }>({ id: '' });
  const leaving = useRef(false);
  useEffect(() => {
    if (cardId === null) return;
    const status = columns.find(({ cards }) => cards.some(({ id }) => id === cardId))?.status;
    // A card that has left the board keeps the column it was last seen in.
    if (status !== undefined || last.current.id !== cardId) last.current = { id: cardId, status };
  });
  useEffect(() => {
    // Gone back, whatever card the address names now.
    const arrived = () => {
      leaving.current = false;
    };
    window.addEventListener('popstate', arrived);
    return () => {
      window.removeEventListener('popstate', arrived);
    };
  }, []);

  // Whether this entry of the history was added here, with the board right before it.
  const openedHere = () =>
    (window.history.state as { openedHere?: boolean } | null)?.openedHere === true;

  return {
    cardId,
    linkOf: (id: string) => {
      const href = `${boardHref(boardId)}/cards/${id}`;
      return {
        href,
        open: () => {
          // One Back closes the panel, however many cards were looked at.
          // The address of the window: a second click can come before the page has answered.
          if (cardIn(window.location.pathname) === null)
            window.history.pushState({ openedHere: true }, '', href);
          else window.history.replaceState({ openedHere: openedHere() }, '', href);
        },
      };
    },
    close: () => {
      // A second press before the first has arrived would go back past the board.
      if (leaving.current) return;
      if (!openedHere()) {
        // Opened by its address: going back could leave the app.
        window.history.replaceState(null, '', boardHref(boardId));
        return;
      }
      leaving.current = true;
      window.history.back();
    },
    giveFocusBack: () => {
      // Not taken from where the person has gone while the panel slid away.
      if (document.activeElement !== document.body) return;
      const { id, status } = last.current;
      // The card, or else its column, or else, when that is not shown, the search.
      for (const selector of [
        `[data-card-id="${CSS.escape(id)}"] a`,
        `#column-${status ?? ''}`,
        '[data-search]',
      ]) {
        const target = document.querySelector<HTMLElement>(selector);
        target?.focus();
        if (document.activeElement === target) return;
      }
    },
  };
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
