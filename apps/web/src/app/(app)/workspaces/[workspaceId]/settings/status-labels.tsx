'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  type CardStatus,
  cardStatusSchema,
  type StatusLabels,
  statusLabelsSchema,
  updateStatusLabelsRequestSchema,
  type WorkspaceDetail,
} from '@workaholyx/contracts';
import { StoredForm } from '../../../../../components/stored-form';
import { Field } from '../../../../../components/ui/field';
import { Input } from '../../../../../components/ui/input';
import { request } from '../../../../../lib/api/client';
import { explain } from '../../../../../lib/api/errors';
import { useChange } from '../../../../../lib/session/change';
import { workspaceKey } from '../../workspace-list';
import { useWorkspace } from '../workspace';

/** What a status means, whatever a workspace calls it. */
const MEANINGS: Record<CardStatus, string> = {
  TO_DO: 'To Do',
  IN_PROGRESS: 'In Progress',
  AWAITING_REVIEW: 'Awaiting Review',
  IN_REVIEW: 'In Review',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};
const STATUSES = cardStatusSchema.options;
const MESSAGES = Object.fromEntries(
  STATUSES.map((status) => [status, 'Enter a name of at most 40 characters.']),
);
const TAKEN =
  'Two statuses cannot have the same name. Capital and small letters count as the same.';
const UNKNOWN = 'We could not find out whether the names were saved.';

const textsOf = (labels: StatusLabels) => ({ ...labels });

/** What the boards of the workspace call their statuses (FR-11). */
export function StatusNames() {
  const { workspace, isWorkspaceOwner } = useWorkspace();
  return (
    <section aria-labelledby="statuses" className="flex flex-col gap-4">
      <h2 id="statuses" className="text-title-lg">
        Status names
      </h2>
      <p className="text-muted-foreground">
        The new names show on every board of this workspace. A status keeps its meaning, whatever
        its name is.
      </p>
      {isWorkspaceOwner ? (
        <NamesForm />
      ) : (
        <dl className="flex flex-col gap-4">
          {STATUSES.map((status) => (
            <div key={status}>
              <dt className="text-label text-muted-foreground">{MEANINGS[status]}</dt>
              <dd className="wrap-anywhere">{workspace.labels[status]}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function NamesForm() {
  const { user, workspace } = useWorkspace();
  const cache = useQueryClient();
  const change = useChange(user);
  return (
    <StoredForm
      schema={updateStatusLabelsRequestSchema.shape.labels}
      messages={MESSAGES}
      source={workspace.labels}
      textsOf={textsOf}
      save={(body) =>
        change(async () => {
          const labels = await request('PATCH', `/workspaces/${workspace.id}/status-labels`, {
            body: { labels: body },
            schema: statusLabelsSchema,
          }).catch(explain({ STATUS_LABEL_TAKEN: TAKEN }, UNKNOWN));
          // Not over a refusal that came meanwhile: the workspace would show again.
          cache.setQueryData<WorkspaceDetail | string>(workspaceKey(user, workspace.id), (read) =>
            typeof read === 'object' ? { ...read, labels } : undefined,
          );
          return labels;
        })
      }
    >
      {(errors) =>
        STATUSES.map((status) => (
          <Field
            key={status}
            label={MEANINGS[status]}
            hint={
              (status === 'AWAITING_REVIEW' || status === 'IN_REVIEW') &&
              'Used only while review is required.'
            }
            error={errors[status]}
          >
            {(control) => (
              <Input
                name={status}
                autoComplete="off"
                defaultValue={workspace.labels[status]}
                {...control}
              />
            )}
          </Field>
        ))
      }
    </StoredForm>
  );
}
