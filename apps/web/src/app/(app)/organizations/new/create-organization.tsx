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

/** A request to create; `pending` until it has ended, with or without an answer. */
interface Note {
  readonly userId: string;
  pending: boolean;
}

/**
 * The requests that are under way, or whose result was lost and that the person has not left yet.
 * Outside the component, because the page can be gone when the answer arrives, and what cuts a
 * request off (a sign-out, another tab) also builds the form again. Compared with the person on
 * the page: never shown to another account.
 */
let unseen: readonly Note[] = [];

export function CreateOrganization() {
  return (
    <RequireSession audience="verified">{(user) => <CreateForm user={user} />}</RequireSession>
  );
}

function CreateForm({ user }: { user: CurrentUser }) {
  const router = useRouter();
  const change = useChange(user);
  const [unsure, setUnsure] = useState(() => unseen.some((note) => note.userId === user.id));
  const submit = useRef<HTMLButtonElement>(null);
  useEffect(
    () => () => {
      // Not when the page is only built again. A request under way can still be lost.
      if (window.location.pathname === PATH) return;
      unseen = unseen.filter((note) => note.pending || note.userId !== user.id);
    },
    [user.id],
  );

  const form = useForm(
    createOrganizationRequestSchema,
    ORGANIZATION_MESSAGES,
    async ({ name, description }) => {
      // Noted before `/me` is read: the form can be opened again meanwhile.
      const own: Note = { userId: user.id, pending: true };
      unseen = [...unseen, own];
      const forget = () => {
        unseen = unseen.filter((note) => note !== own);
      };
      let sent = false;
      const { id } = await change(() => {
        sent = true;
        return request('POST', '/organizations', {
          // The API takes no null here.
          body: { name, description: description ?? undefined },
          schema: organizationSchema,
        }).catch(explain({}, UNKNOWN));
      }).catch((error: unknown) => {
        own.pending = false;
        const code = error instanceof ApiError ? error.code : null;
        // Sent, and no code (also when cut off) or a 500: it can have been created.
        if (!sent || (code !== null && code !== 'INTERNAL_ERROR')) forget();
        else setUnsure(true);
        throw error;
      });
      forget();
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
