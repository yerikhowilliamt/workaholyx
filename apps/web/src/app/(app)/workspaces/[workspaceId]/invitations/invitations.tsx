'use client';

import { useQueryClient } from '@tanstack/react-query';
import { Invitations as SharedInvitations } from '../../../../../components/invitations';
import { workspaceKey } from '../../workspace-list';
import { useWorkspace } from '../workspace';

export function Invitations() {
  const { user, workspace, canManage } = useWorkspace();
  const cache = useQueryClient();
  if (!canManage) {
    return <p>Only an owner of the workspace or of the organization can see its invitations.</p>;
  }
  return (
    <SharedInvitations
      user={user}
      kind="workspace"
      id={workspace.id}
      ownersOnly={workspace.status === 'PENDING_ACTIVATION'}
      refused={() => {
        void cache.invalidateQueries({ queryKey: workspaceKey(user, workspace.id), exact: true });
      }}
    />
  );
}
