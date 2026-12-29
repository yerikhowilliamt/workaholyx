'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { errorText } from '../lib/api/errors';
import { useAction } from '../lib/forms/use-form';
import { signOut, useSession } from '../lib/session/session';
import { AccountMenu } from './account-menu';
import { Alert } from './ui/alert';
import { Wordmark } from './wordmark';

/**
 * The navigation bar at the top of every page behind the sign-in (design.md 6.6). It shows before
 * `/me` has answered; what belongs to an account only after it. Sticky, not fixed: a banner above
 * it pushes it down and stays readable. The header is filled, so that nothing shows through around
 * the error of a sign-out.
 */
export function TopNavigation() {
  const session = useSession();
  const { pending, failure, run } = useAction(signOut);
  return (
    <header className="sticky top-0 z-40 bg-background">
      <div className="flex h-bar items-center justify-between px-gutter">
        <Link href="/" className="flex min-h-11 items-center rounded-sm">
          <Wordmark />
        </Link>
        {session.status === 'verified' && (
          <AccountMenu name={session.user.name} signingOut={pending} onSignOut={run} />
        )}
      </div>
      {failure !== undefined && <SignOutError error={failure} />}
    </header>
  );
}

/** Ends when the person opens another page, and stays away when they come back. */
function SignOutError({ error }: { error: unknown }) {
  const pathname = usePathname();
  const [page, setPage] = useState<string | null>(pathname);
  if (page !== null && page !== pathname) setPage(null);
  if (page !== pathname) return null;
  return (
    <div className="mx-auto max-w-3xl px-gutter pb-2">
      <Alert tone="danger">{errorText(error)}</Alert>
    </div>
  );
}
