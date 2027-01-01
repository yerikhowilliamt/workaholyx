'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { errorText } from '../lib/api/errors';
import { useAction } from '../lib/forms/use-form';
import { signOut, useSession } from '../lib/session/session';
import { AccountMenu } from './account-menu';
import { Location } from './location';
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
  const bar = useRef<HTMLElement>(null);
  useUncoveredFocus(bar);
  return (
    <header ref={bar} data-bar className="sticky top-0 z-40 bg-background">
      <div className="flex h-bar items-center justify-between gap-3 px-gutter">
        <div className="flex min-w-0 items-center gap-3">
          <Link href="/" className="flex min-h-11 shrink-0 items-center rounded-sm">
            <Wordmark />
          </Link>
          {session.status === 'verified' && <Location user={session.user} />}
        </div>
        {session.status === 'verified' && (
          <AccountMenu name={session.user.name} signingOut={pending} onSignOut={run} />
        )}
      </div>
      {failure !== undefined && <SignOutError error={failure} />}
    </header>
  );
}

/**
 * Scrolls a control that Tab has given the focus out from under the bar. A browser leaves one that
 * is partly covered where it is: Firefox, and for a filled text box Chromium too.
 */
function useUncoveredFocus(bar: RefObject<HTMLElement | null>) {
  useEffect(() => {
    // When the key is up: the browser has done its own scrolling by then.
    const uncover = ({ key, ctrlKey, metaKey }: KeyboardEvent) => {
      // With Ctrl or Cmd the key goes to another tab or window and moves no focus here. Not Alt:
      // Option+Tab is how Safari reaches a link.
      if (key !== 'Tab' || ctrlKey || metaKey) return;
      const focused = document.activeElement;
      if (focused?.closest('main') == null || bar.current === null) return;
      const gap = focused.getBoundingClientRect().top - bar.current.getBoundingClientRect().bottom;
      // The focus ring stands 4px outside its control.
      if (gap < 4) window.scrollBy(0, gap - 16);
    };
    document.addEventListener('keyup', uncover);
    return () => {
      document.removeEventListener('keyup', uncover);
    };
  }, [bar]);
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
