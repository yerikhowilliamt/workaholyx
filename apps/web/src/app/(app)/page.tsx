'use client';

import type { CurrentUser } from '@workaholyx/contracts';
import { PageHeading } from '../../components/page-heading';
import { ButtonLink } from '../../components/ui/button';
import { RequireSession } from '../../lib/session/require-session';
import { MyInvitations } from './my-invitations';
import { OrganizationList, useOrganizations } from './organizations/organization-list';

export default function HomePage() {
  return (
    <>
      <PageHeading className="text-display-lg">Welcome</PageHeading>
      <RequireSession audience="verified">
        {(user) => (
          <>
            <p className="text-body-lg font-medium wrap-anywhere">{user.name}</p>
            <MyInvitations user={user} />
            <Organizations user={user} />
          </>
        )}
      </RequireSession>
    </>
  );
}

function Organizations({ user }: { user: CurrentUser }) {
  const list = useOrganizations(user);
  const create = <ButtonLink href="/organizations/new">New organization</ButtonLink>;
  // The empty state holds the button itself, so it waits for the first answer.
  const beside = list.items === undefined ? list.error !== null : list.items.length > 0;
  return (
    <section aria-labelledby="organizations" className="flex flex-col gap-4">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-3">
        <h2 id="organizations" className="text-title-lg">
          Organizations
        </h2>
        {beside && create}
      </div>
      <OrganizationList
        list={list}
        empty={
          <div className="flex flex-col items-start gap-4">
            <h3 className="text-display-md">No organizations yet</h3>
            <p className="text-body-lg text-muted-foreground">
              Create one to start working with your team.
            </p>
            {create}
          </div>
        }
      />
    </section>
  );
}
