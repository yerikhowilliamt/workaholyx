'use client';

import {
  type CurrentUser,
  type Organization,
  organizationSchema,
  type WorkspaceDetail,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { useSelectedLayoutSegment } from 'next/navigation';
import { createContext, type ReactNode, useContext } from 'react';
import { Scope, ScopeAddress, ScopeHead } from '../../../../components/scope';
import { Sections } from '../../../../components/sections';
import { organizationKey, ROLE_NAMES } from '../../organizations/organization-list';
import { workspaceKey } from '../workspace-list';

interface Shown {
  readonly user: CurrentUser;
  readonly organization: Organization;
  readonly workspace: WorkspaceDetail;
  /** An effective Workspace Owner: alone chooses the reviewers. */
  readonly isWorkspaceOwner: boolean;
  /** A Workspace Owner or an owner of the organization: acts on members and invitations. */
  readonly canManage: boolean;
}

const ShownContext = createContext<Shown | null>(null);

/** The workspace of the address, its organization and the person, for a page inside the layout. */
export function useWorkspace(): Shown {
  const shown = useContext(ShownContext);
  if (shown === null) throw new Error('useWorkspace() is for the pages of a workspace.');
  return shown;
}

/**
 * What every page of one workspace shares. It reads the workspace, then its organization, whose
 * name it shows and whose role the workspace's answer does not hold. An owner of the organization
 * can read a workspace in which they have no role.
 */
export function WorkspacePage({ children }: { children: ReactNode }) {
  // The form for a new board is no section of the workspace: it has a heading of its own.
  const isCreating = useSelectedLayoutSegment() === 'boards';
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
              {(organization, organizationFailure) => {
                // The organization could be read, so the person is active in it.
                const isActive = workspace.membership?.status === 'ACTIVE';
                const isWorkspaceOwner = isActive && workspace.membership?.role === 'OWNER';
                const canManage = isWorkspaceOwner || organization.membership.role === 'OWNER';
                const base = `/workspaces/${id}`;
                return (
                  <>
                    {isCreating ? (
                      <ScopeHead up={{ href: base, text: workspace.name }} title="New board" />
                    ) : (
                      <>
                        <ScopeHead
                          up={{
                            href: `/organizations/${organization.id}`,
                            text: organization.name,
                          }}
                          title={workspace.name}
                        >
                          <Role membership={workspace.membership} />
                        </ScopeHead>
                        <Sections
                          label="Workspace"
                          items={[
                            { href: base, text: 'Overview' },
                            { href: `${base}/members`, text: 'Members' },
                            ...(canManage
                              ? [{ href: `${base}/invitations`, text: 'Invitations' }]
                              : []),
                            { href: `${base}/settings`, text: 'Settings' },
                          ]}
                        />
                      </>
                    )}
                    {failure === false ? organizationFailure : failure}
                    <ShownContext
                      value={{ user, organization, workspace, isWorkspaceOwner, canManage }}
                    >
                      {children}
                    </ShownContext>
                  </>
                );
              }}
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
