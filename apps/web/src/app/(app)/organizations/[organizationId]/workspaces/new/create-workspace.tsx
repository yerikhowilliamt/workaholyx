'use client';

import {
  createWorkspaceRequestSchema,
  type CurrentUser,
  type Organization,
  type Workspace,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { FormError } from '../../../../../../components/form-error';
import { Alert } from '../../../../../../components/ui/alert';
import { Button } from '../../../../../../components/ui/button';
import { Field } from '../../../../../../components/ui/field';
import { Input } from '../../../../../../components/ui/input';
import { Select } from '../../../../../../components/ui/select';
import { Textarea } from '../../../../../../components/ui/textarea';
import { request } from '../../../../../../lib/api/client';
import { explain } from '../../../../../../lib/api/errors';
import { useForm } from '../../../../../../lib/forms/use-form';
import { useCreation } from '../../../../../../lib/session/creation';
import { startingTimeZone, timeZones } from '../../../../../../lib/time-zones';
import { useWorkspaces, WorkspaceList } from '../../../../workspaces/workspace-list';
import { useOrganization } from '../../organization';

export const WORKSPACE_MESSAGES = {
  name: 'Enter a name of at most 100 characters.',
  description: 'Enter a description of at most 1,000 characters.',
  timezone: 'Choose a time zone from the list.',
};

const UNKNOWN = 'We could not find out whether the workspace was created.';

export function CreateWorkspace() {
  const { user, organization } = useOrganization();
  if (organization.membership.role !== 'OWNER') {
    return <p>Only an owner of the organization can create a workspace.</p>;
  }
  return <CreateForm user={user} organization={organization} />;
}

function CreateForm({ user, organization }: { user: CurrentUser; organization: Organization }) {
  const router = useRouter();
  const { unsure, change } = useCreation(user);
  const submit = useRef<HTMLButtonElement>(null);

  const form = useForm(
    createWorkspaceRequestSchema,
    WORKSPACE_MESSAGES,
    async ({ name, description, timezone }) => {
      const { id } = await change(() =>
        request('POST', `/organizations/${organization.id}/workspaces`, {
          // The API takes no null here.
          body: { name, description: description ?? undefined, timezone },
          schema: workspaceDetailSchema,
        }).catch(explain({}, UNKNOWN)),
      );
      // The person has gone to another page and stays there.
      if (submit.current === null) return;
      // Not kept in the history: the back button would offer to create it again.
      router.replace(`/workspaces/${id}`);
    },
  );

  return (
    <>
      <form {...form.props} className="flex flex-col gap-4">
        <FormError error={form.error} />
        {unsure && (
          <Alert tone="warning">
            The result of an earlier request was not shown, so the workspace may exist already. Look
            for it in the workspaces below before you create it again. The newest is at the end of
            the list.
          </Alert>
        )}
        <WorkspaceFields errors={form.errors} />
        <Button ref={submit} type="submit" size="lg" loading={form.pending}>
          Create workspace
        </Button>
      </form>
      {unsure && <Existing user={user} organization={organization} />}
    </>
  );
}

function Existing({ user, organization }: { user: CurrentUser; organization: Organization }) {
  return (
    <section aria-labelledby="existing" className="flex flex-col gap-4">
      <h2 id="existing" className="text-title-lg">
        Workspaces of this organization
      </h2>
      <WorkspaceList
        organization={organization}
        list={useWorkspaces(user, organization.id)}
        empty={<p className="text-muted-foreground">There are no workspaces yet.</p>}
      />
    </section>
  );
}

/** What a person can say about a workspace. */
export function WorkspaceFields({
  errors,
  stored,
}: {
  errors: Partial<Readonly<Record<string, string>>>;
  /** What the fields start with, for a workspace that exists. */
  stored?: Pick<Workspace, 'name' | 'description' | 'timezone'>;
}) {
  const [start] = useState(() => stored?.timezone ?? startingTimeZone());
  const chosen = stored?.timezone ?? start;
  // Only grows: a select that loses the chosen option chooses another one by itself.
  const [zones, setZones] = useState(() => timeZones(start));
  if (!zones.includes(chosen)) setZones([...zones, chosen].sort());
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
      <Field
        label="Time zone"
        error={errors.timezone}
        hint={
          stored &&
          'Deadlines are shown in this time zone. If you change it, every deadline keeps its moment, and only the displayed time changes.'
        }
      >
        {(control) => (
          <Select name="timezone" defaultValue={start} {...control}>
            {zones.map((each) => (
              <option key={each} value={each}>
                {each}
              </option>
            ))}
          </Select>
        )}
      </Field>
    </>
  );
}
