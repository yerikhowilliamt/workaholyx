'use client';

import Link from 'next/link';
import { errorText } from '../lib/api/errors';
import { useAction } from '../lib/forms/use-form';
import { signOut, useSession } from '../lib/session/session';
import { AccountMenu } from './account-menu';
import { Alert } from './ui/alert';
import { Wordmark } from './wordmark';

/**
 * The capsule at the top of every page behind the sign-in (design.md 6.6). It shows before `/me`
 * has answered; what belongs to an account only after it. Sticky, not fixed: a banner above it
 * pushes it down and stays readable.
 */
export function TopNavigation() {
  const session = useSession();
  const { pending, failure, run } = useAction(signOut);
  return (
    <header className="sticky top-3 z-40 mx-3 md:top-3.5 md:mx-4">
      <div className="mx-auto flex h-12 max-w-dock items-center justify-between rounded-full bg-popover pr-1.5 pl-4 shadow-elevation-2">
        <Link href="/" className="flex min-h-11 items-center gap-2 rounded-sm">
          <span aria-hidden="true" className="size-mark rounded-xs bg-primary" />
          <Wordmark />
        </Link>
        {session.status === 'verified' && (
          <AccountMenu name={session.user.name} signingOut={pending} onSignOut={run} />
        )}
      </div>
      {failure !== undefined && (
        <div className="mx-auto mt-2 max-w-dock">
          <Alert tone="danger">{errorText(failure)}</Alert>
        </div>
      )}
    </header>
  );
}
