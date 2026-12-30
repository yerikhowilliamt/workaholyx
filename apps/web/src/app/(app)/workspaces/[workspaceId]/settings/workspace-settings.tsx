'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  updateWorkspaceRequestSchema,
  type WorkspaceDetail,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { Leave } from '../../../../../components/leave';
import { StoredForm } from '../../../../../components/stored-form';
import { request } from '../../../../../lib/api/client';
import { explain } from '../../../../../lib/api/errors';
import { useChange } from '../../../../../lib/session/change';
import {
  WORKSPACE_MESSAGES,
  WorkspaceFields,
} from '../../../organizations/[organizationId]/workspaces/new/create-workspace';
import { workspaceKey } from '../../workspace-list';
import { useWorkspace } from '../workspace';
import { ReviewPolicy } from './review-policy';
import { StatusNames } from './status-labels';

const UNKNOWN = 'We could not find out whether your changes were saved.';

export function WorkspaceSettings() {
  const { user, organization, workspace, isWorkspaceOwner } = useWorkspace();
  return (
    <>
      {isWorkspaceOwner ? <SettingsForm /> : <SettingsText />}
      <ReviewPolicy />
      <StatusNames />
      {workspace.membership?.status === 'ACTIVE' && (
        <Leave
          user={user}
          kind="workspace"
          id={workspace.id}
          name={workspace.name}
          consequences={
            organization.membership.role === 'OWNER'
              ? `Your role in ${workspace.name} ends. You can still open it as an owner of the organization, and the invitations you have sent stay. To get a role again, you need a new invitation.`
              : `You lose access to ${workspace.name}. Your membership in the organization stays. Invitations to this workspace you have sent that nobody has accepted yet are cancelled. To come back, you need a new invitation.`
          }
          lastOwner="You are the last active owner of this workspace. It needs another active owner first."
          next={`/organizations/${organization.id}`}
        />
      )}
    </>
  );
}

function SettingsText() {
  const { workspace } = useWorkspace();
  return (
    <dl className="flex flex-col gap-4">
      <div>
        <dt className="text-label text-muted-foreground">Name</dt>
        <dd className="wrap-anywhere">{workspace.name}</dd>
      </div>
      <div>
        <dt className="text-label text-muted-foreground">Description</dt>
        <dd className="wrap-anywhere whitespace-pre-line">
          {workspace.description ?? 'No description.'}
        </dd>
      </div>
      <div>
        <dt className="text-label text-muted-foreground">Time zone</dt>
        <dd className="wrap-anywhere">{workspace.timezone}</dd>
      </div>
    </dl>
  );
}

const textsOf = ({ name, description, timezone }: WorkspaceDetail) => ({
  name,
  description: description ?? '',
  timezone,
});

function SettingsForm() {
  const { user, workspace } = useWorkspace();
  const cache = useQueryClient();
  const change = useChange(user);
  return (
    <StoredForm
      schema={updateWorkspaceRequestSchema}
      messages={WORKSPACE_MESSAGES}
      source={workspace}
      textsOf={textsOf}
      save={(body) =>
        change(async () => {
          const answer = await request('PATCH', `/workspaces/${workspace.id}`, {
            body,
            schema: workspaceDetailSchema,
          }).catch(explain({}, UNKNOWN));
          // Only this form's fields: another section can have saved since this was sent.
          const { name, description, timezone } = answer;
          // Not over a refusal that came meanwhile: the workspace would show again.
          cache.setQueryData<WorkspaceDetail | string>(workspaceKey(user, workspace.id), (read) =>
            typeof read === 'object' ? { ...read, name, description, timezone } : undefined,
          );
          return answer;
        })
      }
    >
      {(errors) => <WorkspaceFields errors={errors} stored={workspace} />}
    </StoredForm>
  );
}
