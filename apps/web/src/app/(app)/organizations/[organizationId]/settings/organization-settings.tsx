'use client';

import { useQueryClient } from '@tanstack/react-query';
import { organizationSchema, updateOrganizationRequestSchema } from '@workaholyx/contracts';
import { useRef, useState } from 'react';
import { FormError } from '../../../../../components/form-error';
import { Alert } from '../../../../../components/ui/alert';
import { Button } from '../../../../../components/ui/button';
import { request } from '../../../../../lib/api/client';
import { explain } from '../../../../../lib/api/errors';
import { useForm } from '../../../../../lib/forms/use-form';
import { useChange } from '../../../../../lib/session/change';
import { ORGANIZATION_MESSAGES, OrganizationFields } from '../../new/create-organization';
import { organizationKey, useOrganization } from '../organization';

const UNKNOWN =
  'We could not find out whether your changes are saved. Save them again to make sure.';

export function OrganizationSettings() {
  const { organization } = useOrganization();
  if (organization.membership.role === 'OWNER') return <SettingsForm />;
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

function SettingsForm() {
  const { user, organization } = useOrganization();
  const cache = useQueryClient();
  const change = useChange(user);
  const [result, setResult] = useState<'saved' | 'unchanged'>();
  const submit = useRef<HTMLButtonElement>(null);

  const form = useForm(
    updateOrganizationRequestSchema,
    ORGANIZATION_MESSAGES,
    async ({ name, description }) => {
      setResult(undefined);
      // Only what differs: another owner can have changed the other field meanwhile.
      const body = {
        ...(name !== organization.name && { name }),
        ...(description !== organization.description && { description }),
      };
      if (Object.keys(body).length === 0) {
        setResult('unchanged');
        return;
      }
      await change(async () => {
        const saved = await request('PATCH', `/organizations/${organization.id}`, {
          body,
          schema: organizationSchema,
        }).catch(explain({}, UNKNOWN));
        cache.setQueryData(organizationKey(user, organization.id), saved);
      });
      // The fields follow the stored values again.
      submit.current?.form?.reset();
      setResult('saved');
    },
  );

  return (
    <form {...form.props} className="flex flex-col gap-4">
      {result === 'saved' && <Alert tone="success">Your changes are saved.</Alert>}
      {result === 'unchanged' && <Alert tone="info">There are no changes to save.</Alert>}
      <FormError error={form.error} />
      <OrganizationFields errors={form.errors} stored={organization} />
      <Button ref={submit} type="submit" size="lg" loading={form.pending}>
        Save changes
      </Button>
    </form>
  );
}
