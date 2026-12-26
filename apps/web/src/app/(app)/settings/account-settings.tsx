'use client';

import { TextLink } from '../../../components/text-link';
import { Card } from '../../../components/ui/card';
import { RequireSession } from '../../../lib/session/require-session';
import { PasswordForm } from './password-form';

const LINK_PAGE = '/settings/google';

export function AccountSettings({ googleAvailable }: { googleAvailable: boolean }) {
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
          {(user.googleLinked || googleAvailable) && (
            <Card>
              <h2 className="text-title-lg">Google</h2>
              {/* No way to unlink: the product has none (AC-49). */}
              {user.googleLinked ? (
                <p>Google is linked. You can sign in with it.</p>
              ) : (
                <p>
                  <TextLink
                    href={LINK_PAGE}
                    // Google's button needs the policy of a document loaded at that address.
                    onNavigate={(event) => {
                      event.preventDefault();
                      window.location.assign(LINK_PAGE);
                    }}
                  >
                    Link a Google account
                  </TextLink>
                </p>
              )}
            </Card>
          )}
        </>
      )}
    </RequireSession>
  );
}
