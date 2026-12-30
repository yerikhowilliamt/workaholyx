'use client';

import { Leave } from '../../../../../components/leave';
import { useWorkspace } from '../workspace';

export function WorkspaceSettings() {
  const { user, organization, workspace } = useWorkspace();
  if (workspace.membership?.status !== 'ACTIVE') {
    return <p>You have no active role in this workspace.</p>;
  }
  return (
    <Leave
      user={user}
      kind="workspace"
      id={workspace.id}
      name={workspace.name}
      consequences={
        organization.membership.role === 'OWNER'
          ? `Your role in ${workspace.name} ends. You can still open it as an owner of the organization, and the invitations you have sent stay. To get a role again, you need a new invitation.`
          : `You lose access to ${workspace.name}. Your membership in the organization stays. Invitations to this workspace you have sent that nobody has accepted yet are cancelled. To come back, you need a new invitation.`
      }
      lastOwner="You are the last active owner of this workspace. It needs another active owner first."
      next={`/organizations/${organization.id}`}
    />
  );
}
