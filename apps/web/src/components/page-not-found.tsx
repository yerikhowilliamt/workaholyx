'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { redirect } from '../lib/session/require-session';
import { signOutWasAsked, useSession } from '../lib/session/session';
import { PageHeading } from './page-heading';

/** What every 404 page says. The page around it has the `<main>`, which the app layout gives. */
export function PageNotFound() {
  const router = useRouter();
  const { status } = useSession();
  useEffect(() => {
    // A 404 page is for everyone, so it has no RequireSession that leads away from its address.
    if (status === 'signed-out' && signOutWasAsked()) redirect('/sign-in', router);
  }, [status, router]);
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <PageHeading className="text-display-md">Page not found</PageHeading>
      <p className="text-body-lg text-muted-foreground">There is nothing at this address.</p>
      <Link href="/" className="inline-flex min-h-11 items-center text-body-lg underline">
        Go to the start page
      </Link>
    </div>
  );
}
