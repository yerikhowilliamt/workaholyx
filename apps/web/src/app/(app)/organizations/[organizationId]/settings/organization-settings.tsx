'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  type Organization,
  organizationSchema,
  updateOrganizationRequestSchema,
} from '@workaholyx/contracts';
import { Leave } from '../../../../../components/leave';
import { StoredForm } from '../../../../../components/stored-form';
import { request } from '../../../../../lib/api/client';
import { explain } from '../../../../../lib/api/errors';
import { useChange } from '../../../../../lib/session/change';
import { ORGANIZATION_MESSAGES, OrganizationFields } from '../../new/create-organization';
import { organizationKey, useOrganization } from '../organization';

const UNKNOWN =
  'We could not find out whether your changes are saved. Save them again to make sure.';

export function OrganizationSettings() {
  const { user, organization } = useOrganization();
  return (
    <>
      {organization.membership.role === 'OWNER' ? <SettingsForm /> : <SettingsText />}
      <Leave
        user={user}
        kind="organization"
        id={organization.id}
        name={organization.name}
        consequences="You lose access to this organization, and your membership in every workspace of it ends. Invitations you have sent that nobody has accepted yet are cancelled. To come back, you need a new invitation."
        lastOwner="You are the last active owner of this organization or of one of its workspaces. It needs another active owner first."
        next="/"
      />
    </>
  );
}

function SettingsText() {
  const { organization } = useOrganization();
  return (
    <dl className="flex flex-col gap-4">
      <div>
        <dt className="text-label text-muted-foreground">Name</dt>
        <dd className="wrap-anywhere">{organization.name}</dd>
      </div>
      <div>
        <dt className="text-label text-muted-foreground">Description</dt>
        <dd className="wrap-anywhere whitespace-pre-line">
          {organization.description ?? 'No description.'}
        </dd>
      </div>
    </dl>
  );
}

const textsOf = ({ name, description }: Organization) => ({
  name,
  description: description ?? '',
});

function SettingsForm() {
  const { user, organization } = useOrganization();
  const cache = useQueryClient();
  const change = useChange(user);
  return (
    <StoredForm
      schema={updateOrganizationRequestSchema}
      messages={ORGANIZATION_MESSAGES}
      source={organization}
      textsOf={textsOf}
      save={(body) =>
        change(async () => {
          const answer = await request('PATCH', `/organizations/${organization.id}`, {
            body,
            schema: organizationSchema,
          }).catch(explain({}, UNKNOWN));
          // Not over a refusal that came meanwhile: the organization would show again.
          cache.setQueryData(organizationKey(user, organization.id), (read: unknown) =>
            typeof read === 'object' ? answer : undefined,
          );
          return answer;
        })
      }
    >
      {(errors) => <OrganizationFields errors={errors} stored={organization} />}
    </StoredForm>
  );
}
