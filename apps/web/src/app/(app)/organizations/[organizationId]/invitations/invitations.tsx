'use client';

import { useQueryClient } from '@tanstack/react-query';
import { Invitations as SharedInvitations } from '../../../../../components/invitations';
import { organizationKey, useOrganization } from '../organization';

export function Invitations() {
  if (useOrganization().organization.membership.role === 'OWNER') return <OwnerInvitations />;
  return <p>Only an owner of the organization can see its invitations.</p>;
}

function OwnerInvitations() {
  const { user, organization } = useOrganization();
  const cache = useQueryClient();
  return (
    <SharedInvitations
      user={user}
      kind="organization"
      id={organization.id}
      refused={() => {
        void cache.invalidateQueries({
          queryKey: organizationKey(user, organization.id),
          exact: true,
        });
      }}
    />
  );
}
