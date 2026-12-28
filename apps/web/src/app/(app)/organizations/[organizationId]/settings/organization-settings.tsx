'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  type Organization,
  organizationSchema,
  updateOrganizationRequestSchema,
} from '@workaholyx/contracts';
import { useEffect, useRef, useState } from 'react';
import { FormError } from '../../../../../components/form-error';
import { Leave } from '../../../../../components/leave';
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

const FIELDS = ['name', 'description'] as const;
type Texts = Record<(typeof FIELDS)[number], string>;

/** The stored values as the fields show them. */
function textsOf({ name, description }: Organization): Texts {
  // A field turns every line break into `\n`.
  return { name, description: (description ?? '').replace(/\r\n?/g, '\n') };
}

function fieldsOf(form: HTMLFormElement) {
  return FIELDS.map(
    (name) =>
      [name, form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement] as const,
  );
}

/**
 * Shows the stored value in every field that still holds the text of `start`; what the person has
 * typed stays. Returns the text each field starts from now.
 */
function follow(form: HTMLFormElement, start: Texts, stored: Texts): Texts {
  const next = { ...start };
  for (const [name, field] of fieldsOf(form)) {
    if (field.value === start[name]) field.value = stored[name];
    if (field.value === stored[name]) next[name] = stored[name];
  }
  return next;
}

function SettingsForm() {
  const { user, organization } = useOrganization();
  const cache = useQueryClient();
  const change = useChange(user);
  const [result, setResult] = useState<'saved' | 'unchanged'>();
  const submit = useRef<HTMLButtonElement>(null);
  // What each field held before the person changed it. React changes no field after its first
  // render, so the fields follow the organization here, whenever it is read again.
  const start = useRef(textsOf(organization));
  useEffect(() => {
    const form = submit.current?.form;
    if (form) start.current = follow(form, start.current, textsOf(organization));
  }, [organization]);

  const form = useForm(
    updateOrganizationRequestSchema,
    ORGANIZATION_MESSAGES,
    async ({ name, description }) => {
      setResult(undefined);
      const form = submit.current?.form;
      if (!form) return;
      const sent = Object.fromEntries(
        fieldsOf(form).map(([field, { value }]) => [field, value]),
      ) as Texts;
      const stored = textsOf(organization);
      // Only what the person has changed: another owner can have changed the rest meanwhile.
      const isChanged = (field: keyof Texts, value: string) =>
        value !== start.current[field] && value !== stored[field];
      const body = {
        ...(isChanged('name', name ?? '') && { name }),
        ...(isChanged('description', description ?? '') && { description }),
      };
      if (Object.keys(body).length === 0) {
        start.current = follow(form, sent, stored);
        setResult('unchanged');
        return;
      }
      const saved = await change(async () => {
        const answer = await request('PATCH', `/organizations/${organization.id}`, {
          body,
          schema: organizationSchema,
        }).catch(explain({}, UNKNOWN));
        // Not over a refusal that came meanwhile: the organization would show again.
        cache.setQueryData(organizationKey(user, organization.id), (read: unknown) =>
          typeof read === 'object' ? answer : undefined,
        );
        return answer;
      });
      // Not what the person has typed since they sent it.
      start.current = follow(form, sent, textsOf(saved));
      setResult('saved');
    },
  );

  return (
    <form {...form.props} className="flex flex-col gap-4">
      {/* A field that is refused before anything is sent leaves `result` as it was. */}
      {form.code === null && result === 'saved' && (
        <Alert tone="success">Your changes are saved.</Alert>
      )}
      {form.code === null && result === 'unchanged' && (
        <Alert tone="info">There are no changes to save.</Alert>
      )}
      <FormError error={form.error} />
      <OrganizationFields errors={form.errors} stored={organization} />
      <Button ref={submit} type="submit" size="lg" loading={form.pending}>
        Save changes
      </Button>
    </form>
  );
}
