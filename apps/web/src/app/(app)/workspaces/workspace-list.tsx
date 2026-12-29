'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  type CurrentUser,
  type Organization,
  type Workspace,
  workspaceSchema,
} from '@workaholyx/contracts';
import { Clock, UserX } from 'lucide-react';
import type { ReactNode } from 'react';
import { List, Row } from '../../../components/list';
import { Chip } from '../../../components/ui/alert';
import { cacheKey } from '../../../lib/query/keys';
import { type PagedList, useList } from '../../../lib/query/use-list';
import { organizationKey, ROLE_NAMES } from '../organizations/organization-list';

export const workspaceKey = (user: CurrentUser, id: string) => cacheKey({ user }, id, 'workspace');

/** The organization's workspaces that the person can see, the newest last. */
export function useWorkspaces(user: CurrentUser, organizationId: string): PagedList<Workspace> {
  const cache = useQueryClient();
  return useList(
    cacheKey({ user }, organizationId, 'workspaces'),
    `/organizations/${organizationId}/workspaces`,
    workspaceSchema,
    {
      refused: () => {
        void cache.invalidateQueries({
          queryKey: organizationKey(user, organizationId),
          exact: true,
        });
      },
    },
  );
}

/**
 * Whether the API lets the person open a workspace of the list. An owner of the organization can
 * open every one, also one in which their own role is deactivated.
 */
export function canOpen({ membership }: Organization, workspace: Workspace): boolean {
  return membership.role === 'OWNER' || workspace.membership?.status === 'ACTIVE';
}

export function WorkspaceList({
  organization,
  list,
  empty,
}: {
  organization: Organization;
  list: PagedList<Workspace>;
  empty: ReactNode;
}) {
  return (
    <List label="Workspaces" list={list} empty={empty}>
      {(workspace) => {
        const { id, name, status, membership } = workspace;
        return (
          <Row
            key={id}
            name={name}
            href={canOpen(organization, workspace) ? `/workspaces/${id}` : undefined}
            meta={membership === null ? undefined : ROLE_NAMES[membership.role]}
          >
            {status === 'PENDING_ACTIVATION' && (
              <Chip tone="info" icon={Clock}>
                Pending
              </Chip>
            )}
            {membership?.status === 'DEACTIVATED' && (
              <Chip tone="warning" icon={UserX}>
                Deactivated
              </Chip>
            )}
          </Row>
        );
      }}
    </List>
  );
}
