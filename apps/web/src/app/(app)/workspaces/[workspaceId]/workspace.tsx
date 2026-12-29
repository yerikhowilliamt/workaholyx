'use client';

import {
  type CurrentUser,
  type Organization,
  organizationSchema,
  type WorkspaceDetail,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { createContext, type ReactNode, useContext } from 'react';
import { Scope, ScopeAddress, ScopeHead } from '../../../../components/scope';
import { cacheKey } from '../../../../lib/query/keys';
import { organizationKey, ROLE_NAMES } from '../../organizations/organization-list';

interface Shown {
  readonly user: CurrentUser;
  readonly organization: Organization;
  readonly workspace: WorkspaceDetail;
}

const ShownContext = createContext<Shown | null>(null);

/** The workspace of the address, its organization and the person, for a page inside the layout. */
export function useWorkspace(): Shown {
  const shown = useContext(ShownContext);
  if (shown === null) throw new Error('useWorkspace() is for the pages of a workspace.');
  return shown;
}

export const workspaceKey = (user: CurrentUser, id: string) => cacheKey({ user }, id, 'workspace');

/**
 * What every page of one workspace shares. It reads the workspace, then its organization, whose
 * name it shows and whose role the workspace's answer does not hold. An owner of the organization
 * can read a workspace in which they have no role.
 */
export function WorkspacePage({ children }: { children: ReactNode }) {
  return (
    <ScopeAddress param="workspaceId">
      {(user, id) => (
        <Scope
          kind="workspace"
          queryKey={workspaceKey(user, id)}
          path={`/workspaces/${id}`}
          schema={workspaceDetailSchema}
        >
          {(workspace, failure) => (
            <Scope
              kind="organization"
              queryKey={organizationKey(user, workspace.organizationId)}
              path={`/organizations/${workspace.organizationId}`}
              schema={organizationSchema}
            >
              {(organization, organizationFailure) => (
                <>
                  <ScopeHead
                    up={{ href: `/organizations/${organization.id}`, text: organization.name }}
                    title={workspace.name}
                  >
                    <Role membership={workspace.membership} />
                  </ScopeHead>
                  {failure === false ? organizationFailure : failure}
                  <ShownContext value={{ user, organization, workspace }}>{children}</ShownContext>
                </>
              )}
            </Scope>
          )}
        </Scope>
      )}
    </ScopeAddress>
  );
}

function Role({ membership }: { membership: WorkspaceDetail['membership'] }) {
  if (membership === null) {
    return 'You have no role in this workspace. You can see it as an owner of the organization.';
  }
  const deactivated = membership.status === 'DEACTIVATED' && ' (deactivated)';
  return (
    <>
      Your role: {ROLE_NAMES[membership.role]}
      {deactivated}
    </>
  );
}
