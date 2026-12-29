'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { InvitationList } from '../../../../../components/invitation-list';
import { InviteForm } from '../../../../../components/invite-form';
import { organizationKey, useOrganization } from '../organization';

export function Invitations() {
  if (useOrganization().organization.membership.role === 'OWNER') return <OwnerInvitations />;
  return <p>Only an owner of the organization can see its invitations.</p>;
}

function OwnerInvitations() {
  const { user, organization } = useOrganization();
  const cache = useQueryClient();
  // What the form says holds an address too: a refused list builds the form again, empty.
  const [refusals, setRefusals] = useState(0);
  // A new command, in the form or in the list, takes away what the other one still says.
  const [sends, setSends] = useState(0);
  const [commands, setCommands] = useState(0);
  return (
    <>
      <InviteForm
        key={refusals}
        user={user}
        kind="organization"
        id={organization.id}
        onCommand={() => {
          setSends((count) => count + 1);
        }}
        otherCommands={commands}
      />
      <InvitationList
        user={user}
        kind="organization"
        id={organization.id}
        onCommand={() => {
          setCommands((count) => count + 1);
        }}
        otherCommands={sends}
        refused={() => {
          setRefusals((count) => count + 1);
          void cache.invalidateQueries({
            queryKey: organizationKey(user, organization.id),
            exact: true,
          });
        }}
      />
    </>
  );
}
