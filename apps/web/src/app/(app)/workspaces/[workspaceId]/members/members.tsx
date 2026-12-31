'use client';

import { useQueryClient } from '@tanstack/react-query';
import { administeredWorkspaceMemberSchema, workspaceMemberSchema } from '@workaholyx/contracts';
import { MemberList } from '../../../../../components/member-list';
import { workspaceKey } from '../../workspace-list';
import { useWorkspace } from '../workspace';

export function Members() {
  const { user, workspace, canManage, isWorkspaceOwner } = useWorkspace();
  const cache = useQueryClient();
  // An owner of the organization keeps their access, which the list of members does not show.
  const stays =
    'An owner of the organization can still open the workspace, and their invitations stay.';
  return (
    <>
      {canManage && (
        <p className="text-muted-foreground">
          A member becomes an owner by accepting an invitation as an owner.
        </p>
      )}
      <MemberList
        user={user}
        kind="workspace"
        id={workspace.id}
        schema={workspaceMemberSchema}
        answerSchema={administeredWorkspaceMemberSchema}
        canManage={canManage}
        canReview={isWorkspaceOwner}
        questions={{
          deactivate: ({ name }) =>
            `${name} can no longer work in ${workspace.name} until an owner reactivates them. Their membership in the organization stays. Invitations to this workspace they have sent that nobody has accepted yet are cancelled for good, also after a reactivation. ${stays}`,
          remove: ({ name }) =>
            `${name}'s membership in ${workspace.name} ends. Their membership in the organization stays. Invitations to this workspace they have sent that nobody has accepted yet are cancelled. To come back, they need a new invitation. ${stays}`,
        }}
        lastOwner={(name) =>
          `${name} is the last active owner of ${workspace.name}. The workspace needs another active owner first.`
        }
        empty={
          <div className="flex flex-col gap-4">
            <h2 className="text-display-md">No members yet</h2>
            <p className="text-body-lg text-muted-foreground">
              The first owner joins by accepting an invitation.
            </p>
          </div>
        }
        refused={() => {
          void cache.invalidateQueries({ queryKey: workspaceKey(user, workspace.id), exact: true });
        }}
      />
    </>
  );
}
