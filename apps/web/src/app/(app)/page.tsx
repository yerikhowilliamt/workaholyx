'use client';

import { PageHeading } from '../../components/page-heading';
import { RequireSession } from '../../lib/session/require-session';

export default function HomePage() {
  return (
    <>
      <PageHeading className="text-display-lg">Welcome</PageHeading>
      <RequireSession audience="verified">
        {({ name }) => (
          <div className="flex flex-col gap-1 text-body-lg">
            <p className="font-medium wrap-anywhere">{name}</p>
            <p className="text-muted-foreground">Organizations will arrive in a later version.</p>
          </div>
        )}
      </RequireSession>
    </>
  );
}
