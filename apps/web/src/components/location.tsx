'use client';

import { noop, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type Board,
  boardSummarySchema,
  type CurrentUser,
  idParamSchema,
  organizationSchema,
  type WorkspaceDetail,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { Archive, ChevronDown, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { organizationKey } from '../app/(app)/organizations/organization-list';
import { boardHref, boardKey, useBoards } from '../app/(app)/workspaces/board-list';
import { canOpen, useWorkspaces, workspaceKey } from '../app/(app)/workspaces/workspace-list';
import { errorText } from '../lib/api/errors';
import { cn } from '../lib/cn';
import { Icon } from './icon';
import { readScope } from './scope';
import { Chip } from './ui/alert';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Spinner } from './ui/spinner';

const MORE_WORKSPACES = 'More workspaces are listed under All workspaces.';
const MORE_BOARDS = 'More boards are listed under All boards.';

/**
 * Where the person is, in the navigation bar (design.md 6.6): the workspace of the address and, on
 * a board's address, the board, each with a menu of the others. It shows only what the page itself
 * has read and was not refused. It sends nothing until a menu is opened, with one exception: once
 * the organization of a board was refused, it reads the workspace and the organization again.
 */
export function Location({ user }: { user: CurrentUser }) {
  const params = useParams<{ workspaceId?: string; boardId?: string }>();
  const board = idParamSchema.safeParse(params.boardId);
  const workspace = idParamSchema.safeParse(params.workspaceId);
  if (board.success) return <OfBoard user={user} id={board.data} />;
  return workspace.success ? <OfWorkspace user={user} id={workspace.data} /> : null;
}

function OfBoard({ user, id }: { user: CurrentUser; id: string }) {
  // `enabled: false` only listens. The page's own function still has to be given: the query takes
  // its options from whoever set them last, and reads again with them after a change.
  const { data } = useQuery({
    queryKey: boardKey(user, id),
    queryFn: readScope(`/boards/${id}`, boardSummarySchema),
    enabled: false,
  });
  // A string is a refusal.
  return typeof data === 'object' ? (
    <OfWorkspace user={user} id={data.board.workspaceId} board={data.board} />
  ) : null;
}

function OfWorkspace({ user, id, board }: { user: CurrentUser; id: string; board?: Board }) {
  const { data } = useQuery({
    queryKey: workspaceKey(user, id),
    queryFn: readScope(`/workspaces/${id}`, workspaceDetailSchema),
    enabled: false,
  });
  // A new one for each place: a button that stayed would take the focus back from the heading of
  // the page, when the menu that led there has closed.
  return typeof data === 'object' ? (
    <Trail key={board?.id ?? id} user={user} workspace={data} board={board} />
  ) : null;
}

function Trail({
  user,
  workspace,
  board,
}: {
  user: CurrentUser;
  workspace: WorkspaceDetail;
  board: Board | undefined;
}) {
  const { data: organization } = useQuery({
    queryKey: organizationKey(user, workspace.organizationId),
    queryFn: readScope(`/organizations/${workspace.organizationId}`, organizationSchema),
    enabled: false,
  });
  // A board's page reads no organization, so its refusal is the page's to tell: the workspace is
  // read again. And the organization once more, or an old refusal would hide the location for good.
  const cache = useQueryClient();
  const isRefused = board !== undefined && typeof organization === 'string';
  useEffect(() => {
    if (!isRefused) return;
    void cache.invalidateQueries({ queryKey: workspaceKey(user, workspace.id), exact: true });
    void cache
      .query({
        queryKey: organizationKey(user, workspace.organizationId),
        queryFn: readScope(`/organizations/${workspace.organizationId}`, organizationSchema),
        staleTime: 0,
      })
      // The read that failed is told to nobody: the location stays hidden.
      .catch(noop);
  }, [isRefused, cache, user, workspace.id, workspace.organizationId]);
  // The pages of a workspace read the organization too. Those of a board do not, and the menu then
  // reads it when it is opened.
  if (typeof organization === 'string' || (board === undefined && organization === undefined)) {
    return null;
  }
  return (
    <nav aria-label="Location" className="flex min-w-0 items-center gap-1 max-md:hidden">
      <Part
        name={workspace.name}
        isLast={board === undefined}
        all={{ href: `/organizations/${workspace.organizationId}`, text: 'All workspaces' }}
      >
        {(failed) => <Workspaces user={user} workspace={workspace} failed={failed} />}
      </Part>
      {board && (
        <>
          <Icon icon={ChevronRight} className="shrink-0 text-muted-foreground" />
          <Part
            name={board.name}
            isLast
            all={{ href: `/workspaces/${workspace.id}`, text: 'All boards' }}
          >
            {(failed) => <Boards user={user} board={board} failed={failed} />}
          </Part>
        </>
      )}
    </nav>
  );
}

/** One part of the trail: its name, with a menu that leads to the others of its kind. */
function Part({
  name,
  isLast,
  all,
  children,
}: {
  name: string;
  isLast: boolean;
  /** The first item of the menu. It is there before the list is, so the focus has no need to move. */
  all: { readonly href: `/${string}`; readonly text: string };
  /** The others; `failed` is told why they are not all there, and '' when that is over. */
  children: (failed: (why: string) => void) => ReactNode;
}) {
  // It is told here because a menu may hold nothing but its items, and without `role="alert"`,
  // which `globals.css` takes for the sign-out error.
  const [failure, setFailure] = useState('');
  return (
    <>
      {/* Not modal: it would take the focus back from the heading of the page it led to. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          {/* An equal share each, and no more than its name needs: a long one cannot cut a short
              one off. */}
          <Button variant="ghost" className="max-w-max min-w-0 flex-1">
            <span className={cn('truncate', isLast && 'font-semibold text-foreground')}>
              {name}
            </span>
            <Icon icon={ChevronDown} className="shrink-0" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-w-sm">
          <DropdownMenuItem asChild>
            <Link href={all.href}>{all.text}</Link>
          </DropdownMenuItem>
          {children(setFailure)}
        </DropdownMenuContent>
      </DropdownMenu>
      <span aria-live="assertive" className="sr-only">
        {failure}
      </span>
    </>
  );
}

/** Mounted with the open menu, as `Boards` is, so the list is read when it is asked for. */
function Workspaces({
  user,
  workspace,
  failed,
}: {
  user: CurrentUser;
  workspace: WorkspaceDetail;
  failed: (why: string) => void;
}) {
  const { items, error, hasMore } = useWorkspaces(user, workspace.organizationId);
  const organization = useQuery({
    queryKey: organizationKey(user, workspace.organizationId),
    queryFn: readScope(`/organizations/${workspace.organizationId}`, organizationSchema),
    // What the page has read is enough.
    refetchOnMount: false,
  });
  const { data } = organization;
  const isRead = typeof data === 'object';
  return (
    <Others
      items={isRead ? items?.filter((each) => canOpen(data, each)) : undefined}
      // A failed later read of the organization is the page's to tell.
      error={error ?? (isRead ? null : organization.error)}
      more={hasMore ? MORE_WORKSPACES : ''}
      current={workspace.id}
      hrefOf={(id) => `/workspaces/${id}`}
      failed={failed}
    />
  );
}

function Boards({
  user,
  board,
  failed,
}: {
  user: CurrentUser;
  board: Board;
  failed: (why: string) => void;
}) {
  const { items, error, hasMore } = useBoards(user, board.workspaceId);
  return (
    <Others
      items={items}
      error={error}
      more={hasMore ? MORE_BOARDS : ''}
      current={board.id}
      hrefOf={boardHref}
      failed={failed}
    />
  );
}

function Others({
  items,
  error,
  more,
  current,
  hrefOf,
  failed,
}: {
  items: readonly { id: string; name: string; status?: string }[] | undefined;
  error: Error | null;
  /** Says that the menu does not hold the whole list; '' when it does. */
  more: string;
  current: string;
  hrefOf: (id: string) => string;
  failed: (why: string) => void;
}) {
  // The menu holds the first page only, and says so.
  const why = error !== null ? errorText(error) : more;
  useEffect(() => {
    failed(why);
    return () => {
      failed('');
    };
  }, [why, failed]);
  if (items === undefined && error === null) {
    return (
      <>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled>
          <Spinner aria-label="Loading" />
        </DropdownMenuItem>
      </>
    );
  }
  const others = (items ?? []).filter((each) => each.id !== current);
  return (
    <>
      {(why !== '' || others.length > 0) && <DropdownMenuSeparator />}
      {why !== '' && <DropdownMenuLabel>{why}</DropdownMenuLabel>}
      {others.map(({ id, name, status }) => (
        <DropdownMenuItem key={id} asChild>
          <Link href={hrefOf(id)}>
            {/* Only the name breaks: a chip that did would be unreadable. */}
            <span className="min-w-0 wrap-anywhere">{name}</span>
            {status === 'ARCHIVED' && (
              <Chip tone="info" icon={Archive}>
                Archived
              </Chip>
            )}
          </Link>
        </DropdownMenuItem>
      ))}
    </>
  );
}
