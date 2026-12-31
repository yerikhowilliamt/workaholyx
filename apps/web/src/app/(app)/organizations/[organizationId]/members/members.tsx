'use client';

import { useQueryClient } from '@tanstack/react-query';
import { administeredMemberSchema, organizationMemberSchema } from '@workaholyx/contracts';
import { MemberList } from '../../../../../components/member-list';
import { organizationKey, useOrganization } from '../organization';

export function Members() {
  if (useOrganization().organization.membership.role === 'OWNER') return <OwnerMembers />;
  return <p>Only an owner of the organization can see its members.</p>;
}

function OwnerMembers() {
  const { user, organization } = useOrganization();
  const cache = useQueryClient();
  return (
    <>
      <p className="text-muted-foreground">
        A member becomes an owner by accepting an invitation as an owner.
      </p>
      <MemberList
        user={user}
        kind="organization"
        id={organization.id}
        schema={organizationMemberSchema}
        answerSchema={administeredMemberSchema}
        questions={{
          deactivate: ({ name, email }) =>
            `${name} (${email}) can no longer open ${organization.name} or any of its workspaces until an owner reactivates them. Invitations they have sent that nobody has accepted yet are cancelled for good, also after a reactivation.`,
          remove: ({ name, email }) =>
            `${name} (${email}) loses access to ${organization.name}, and their membership in every workspace of it ends. Invitations they have sent that nobody has accepted yet are cancelled. To come back, they need a new invitation.`,
        }}
        // Whoever sends it is an active owner of the organization, so it is always about a workspace.
        lastOwner={(name) =>
          `${name} is the last active owner of a workspace in this organization. That workspace needs another active owner first.`
        }
        refused={() => {
          void cache.invalidateQueries({
            queryKey: organizationKey(user, organization.id),
            exact: true,
          });
        }}
      />
    </>
  );
}
