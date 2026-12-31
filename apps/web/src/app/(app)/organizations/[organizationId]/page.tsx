'use client';

import { ButtonLink } from '../../../../components/ui/button';
import { useWorkspaces, WorkspaceList } from '../../workspaces/workspace-list';
import { useOrganization } from './organization';

export default function OrganizationOverviewPage() {
  const { user, organization } = useOrganization();
  const list = useWorkspaces(user, organization.id);
  const create = organization.membership.role === 'OWNER' && (
    <ButtonLink href={`/organizations/${organization.id}/workspaces/new`}>New workspace</ButtonLink>
  );
  // The empty state holds the button itself, so it waits for the first answer.
  const beside = list.items === undefined ? list.error !== null : list.items.length > 0;
  return (
    <>
      {organization.description === null ? (
        <p className="text-muted-foreground">No description.</p>
      ) : (
        <p className="text-body-lg wrap-anywhere whitespace-pre-line">{organization.description}</p>
      )}
      <section aria-labelledby="workspaces" className="flex flex-col gap-4">
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-3">
          <h2 id="workspaces" className="text-title-lg">
            Workspaces
          </h2>
          {beside && create}
        </div>
        <WorkspaceList
          organization={organization}
          list={list}
          empty={
            create === false ? (
              <p className="text-muted-foreground">
                You are not in any workspace of this organization.
              </p>
            ) : (
              <div className="flex flex-col items-start gap-4">
                <h3 className="text-display-md">No workspaces yet</h3>
                <p className="text-body-lg text-muted-foreground">
                  Create one for a team or a project.
                </p>
                {create}
              </div>
            )
          }
        />
      </section>
    </>
  );
}
