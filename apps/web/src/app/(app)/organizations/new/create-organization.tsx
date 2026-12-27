'use client';

import {
  createOrganizationRequestSchema,
  type CurrentUser,
  type Organization,
  organizationSchema,
} from '@workaholyx/contracts';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { FormError } from '../../../../components/form-error';
import { Alert } from '../../../../components/ui/alert';
import { Button } from '../../../../components/ui/button';
import { Field } from '../../../../components/ui/field';
import { Input } from '../../../../components/ui/input';
import { Textarea } from '../../../../components/ui/textarea';
import { request } from '../../../../lib/api/client';
import { ApiError, explain } from '../../../../lib/api/errors';
import { useForm } from '../../../../lib/forms/use-form';
import { useChange } from '../../../../lib/session/change';
import { RequireSession } from '../../../../lib/session/require-session';
import { OrganizationList, useOrganizations } from '../organization-list';

const PATH = '/organizations/new';

export const ORGANIZATION_MESSAGES = {
  name: 'Enter a name of at most 100 characters.',
  description: 'Enter a description of at most 1,000 characters.',
};

const UNKNOWN = 'We could not find out whether the organization was created.';

/**
 * The last request that ended, or can still end, without a result the person has seen. Outside the
 * component, because what cuts a request off (a message of another tab) also builds the form
 * again. Compared with the person on the page: never shown to another account.
 */
let unseen: { readonly userId: string } | undefined;

export function CreateOrganization() {
  return (
    <RequireSession audience="verified">{(user) => <CreateForm user={user} />}</RequireSession>
  );
}

function CreateForm({ user }: { user: CurrentUser }) {
  const router = useRouter();
  const change = useChange(user);
  const [unsure, setUnsure] = useState(() => unseen?.userId === user.id);
  const submit = useRef<HTMLButtonElement>(null);
  useEffect(
    () => () => {
      // Not when the page is only built again.
      if (window.location.pathname !== PATH) unseen = undefined;
    },
    [],
  );

  const form = useForm(
    createOrganizationRequestSchema,
    ORGANIZATION_MESSAGES,
    async ({ name, description }) => {
      const { id } = await change(async () => {
        const earlier = unseen;
        const own = { userId: user.id };
        unseen = own;
        // A known result says nothing about an earlier request. When the person has left the page,
        // the notes are gone already.
        const known = () => {
          if (unseen === own) unseen = earlier;
        };
        try {
          const created = await request('POST', '/organizations', {
            // The API takes no null here.
            body: { name, description: description ?? undefined },
            schema: organizationSchema,
          }).catch(explain({}, UNKNOWN));
          known();
          return created;
        } catch (error) {
          if (error instanceof ApiError) {
            // Without a code, or with a 500, it can have been created.
            if (error.code === null || error.code === 'INTERNAL_ERROR') {
              unseen = own;
              setUnsure(true);
            } else known();
          }
          throw error;
        }
      });
      // The person has gone to another page and stays there.
      if (submit.current === null) return;
      // Not kept in the history: the back button would offer to create it again.
      router.replace(`/organizations/${id}`);
    },
  );

  return (
    <>
      <form {...form.props} className="flex flex-col gap-4">
        <FormError error={form.error} />
        {unsure && (
          <Alert tone="warning">
            The result of an earlier request was not shown, so the organization may exist already.
            Look for it in your organizations below before you create it again. The newest is at the
            end of the list.
          </Alert>
        )}
        <OrganizationFields errors={form.errors} />
        <Button ref={submit} type="submit" size="lg" loading={form.pending}>
          Create organization
        </Button>
      </form>
      {unsure && <Existing user={user} />}
    </>
  );
}

function Existing({ user }: { user: CurrentUser }) {
  return (
    <section aria-labelledby="existing" className="flex flex-col gap-4">
      <h2 id="existing" className="text-title-lg">
        Your organizations
      </h2>
      <OrganizationList
        list={useOrganizations(user)}
        empty={<p className="text-muted-foreground">You have no organizations.</p>}
      />
    </section>
  );
}

/** What a person can say about an organization, here and in its settings. */
export function OrganizationFields({
  errors,
  stored,
}: {
  errors: Partial<Readonly<Record<string, string>>>;
  /** What the fields start with. */
  stored?: Pick<Organization, 'name' | 'description'>;
}) {
  return (
    <>
      <Field label="Name" error={errors.name}>
        {(control) => (
          <Input name="name" autoComplete="off" defaultValue={stored?.name} {...control} />
        )}
      </Field>
      <Field label="Description (optional)" error={errors.description}>
        {(control) => (
          <Textarea name="description" defaultValue={stored?.description ?? ''} {...control} />
        )}
      </Field>
    </>
  );
}
