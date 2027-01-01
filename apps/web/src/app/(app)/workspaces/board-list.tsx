'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  type Board,
  boardSchema,
  type CurrentUser,
  type WorkspaceDetail,
} from '@workaholyx/contracts';
import { Archive } from 'lucide-react';
import type { ReactNode } from 'react';
import { List, Row } from '../../../components/list';
import { Chip } from '../../../components/ui/alert';
import { ButtonLink } from '../../../components/ui/button';
import { cn } from '../../../lib/cn';
import { cacheKey } from '../../../lib/query/keys';
import { type PagedList, useList } from '../../../lib/query/use-list';
import { workspaceKey } from './workspace-list';

// `ButtonLink` has the Primary look only: this is the ghost of design.md 6.1 over it.
export const GHOST_LINK =
  'bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent';

export const boardKey = (user: CurrentUser, id: string) => cacheKey({ user }, id, 'board');

// shortcut: a board has no page of its own yet; point this at it when it does.
export const boardHref = (id: string) => `/boards/${id}/settings`;

/** An effective Workspace Owner: a deactivated role does not count. The rule is written here only. */
export const ownsBoards = ({ membership }: WorkspaceDetail): boolean =>
  membership?.status === 'ACTIVE' && membership.role === 'OWNER';

/** The workspace's boards, archived ones included, in the order they were made. */
export function useBoards(user: CurrentUser, workspaceId: string): PagedList<Board> {
  const cache = useQueryClient();
  return useList(
    cacheKey({ user }, workspaceId, 'boards'),
    `/workspaces/${workspaceId}/boards`,
    boardSchema,
    {
      refused: () => {
        void cache.invalidateQueries({ queryKey: workspaceKey(user, workspaceId), exact: true });
      },
    },
  );
}

export function BoardList({
  list,
  isOwner,
  empty,
}: {
  list: PagedList<Board>;
  isOwner: boolean;
  empty: ReactNode;
}) {
  return (
    <List label="Boards" list={list} empty={empty}>
      {({ id, name, description, status }) => (
        <Row key={id} name={name} description={description}>
          {status === 'ARCHIVED' && (
            <Chip tone="info" icon={Archive}>
              Archived
            </Chip>
          )}
          {isOwner && (
            <ButtonLink
              href={boardHref(id)}
              aria-label={`Settings of ${name}`}
              className={cn(GHOST_LINK, 'h-8 self-start px-3 text-label md:self-auto')}
            >
              Settings
            </ButtonLink>
          )}
        </Row>
      )}
    </List>
  );
}
