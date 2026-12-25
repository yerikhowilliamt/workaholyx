'use client';

import { Card } from '../../../components/ui/card';
import { RequireSession } from '../../../lib/session/require-session';
import { PasswordForm } from './password-form';

export function AccountSettings() {
  return (
    <RequireSession audience="verified">
      {(user) => (
        <>
          <Card>
            <h2 className="text-title-lg">Account</h2>
            {/* Text only: the product has no way to change either (AC-49). */}
            <dl className="flex flex-col gap-3 text-body-lg wrap-anywhere">
              <div>
                <dt className="text-label text-muted-foreground">Name</dt>
                <dd>{user.name}</dd>
              </div>
              <div>
                <dt className="text-label text-muted-foreground">Email</dt>
                <dd>{user.email}</dd>
              </div>
            </dl>
          </Card>
          <Card>
            <h2 className="text-title-lg">Password</h2>
            <PasswordForm user={user} />
          </Card>
        </>
      )}
    </RequireSession>
  );
}
