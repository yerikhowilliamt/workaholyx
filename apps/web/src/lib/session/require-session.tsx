'use client';

import type { CurrentUser } from '@workaholyx/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import { Alert } from '../../components/ui/alert';
import { Button } from '../../components/ui/button';
import { Spinner } from '../../components/ui/spinner';
import { errorText } from '../api/errors';
import { useAction } from '../forms/use-form';
import { mustLeaveDocument, rememberClientId } from '../google';
import { isGooglePage } from '../security-headers';
import { type Audience, destination } from './return-path';
import { refreshSession, signOutWasAsked, useSession } from './session';

/**
 * Shows its children to the people a page is for and sends everyone else to their own page:
 *
 *   <RequireSession audience="verified">{(user) => <Home user={user} />}</RequireSession>
 *
 * Until `/me` has answered it shows that it is loading, and when `/me` cannot be read an error
 * with a retry, because that does not mean signed out. The server renders the loading state only.
 * This is what the interface shows; the API decides every request itself.
 *
 * An account never shows in a document that was loaded for Google's button, except on a page that
 * has the button: the page is loaded first, which ends Google's script and its wider policy.
 */
export function RequireSession({
  audience,
  children,
}: {
  audience: Audience;
  children: ReactNode | ((user: CurrentUser) => ReactNode);
}) {
  const session = useSession();
  const router = useRouter();
  const query = useSearchParams();
  const { status } = session;
  const pathname = usePathname();
  const forAccount = audience !== 'signed-out';
  const reload = forAccount && status === audience && mustLeaveDocument(pathname);
  useEffect(() => {
    // Google's page for an account is there only when the server has a client ID.
    if (forAccount && isGooglePage(pathname)) rememberClientId();
  }, [forAccount, pathname]);
  useEffect(() => {
    if (reload) window.location.reload();
  }, [reload]);
  useEffect(() => {
    if (status === 'loading' || status === 'unreachable') return;
    const path = destination(status, audience, window.location, signOutWasAsked());
    if (path === null) return;
    redirect(path, router);
    // The query too: a `next` that names this same page changes nothing else.
  }, [status, audience, router, query]);
  useEffect(() => {
    // This tab found nobody signed in before the other tab's message said that it was a sign-out,
    // so its address names the last page.
    if (forAccount || status !== 'signed-out' || !signOutWasAsked()) return;
    const { pathname: page, search } = window.location;
    if (new URLSearchParams(search).has('next')) redirect(page, router);
  }, [forAccount, status, router]);

  if (session.status === 'unreachable') {
    return <ReadFailure error={session.error} again={refreshSession} />;
  }
  if (status !== audience || reload) return <Spinner aria-label="Loading" />;
  if (typeof children !== 'function') return children;
  return 'user' in session ? children(session.user) : null;
}

/** Replaces the page, so that the back button does not lead to one that only redirects. */
export function redirect(path: string, router: ReturnType<typeof useRouter>): void {
  if (mustLeaveDocument(new URL(path, window.location.origin).pathname)) {
    window.location.replace(path);
  } else router.replace(path);
}

/** Why something could not be read, and the way to read it again. */
export function ReadFailure({
  error,
  again,
  variant,
  text,
  target,
}: {
  error: unknown;
  again: () => Promise<unknown>;
  variant?: 'secondary';
  /** Said in the place of the error's own words. */
  text?: string | undefined;
  /** Takes the focus when "Try again" had it and the failure is over. */
  target?: RefObject<HTMLElement | null>;
}) {
  const retry = useAction(async () => {
    await again();
  });
  const focused = useRef<Element>(null);
  const button = useRef<HTMLButtonElement>(null);
  const hadFocus = useRef(false);
  // Runs while the button is still in the page.
  useLayoutEffect(
    () => () => {
      const active = document.activeElement;
      hadFocus.current = active === button.current;
      // A panel looks after its own focus. A failure of the page behind it that ends in the same
      // moment would otherwise move that page, and the focus out of the panel.
      focused.current = active?.closest('[role="dialog"]') ? null : active;
    },
    [],
  );
  useEffect(
    () => () => {
      // The button is gone and took the focus with it, and the page shows below its heading. Not
      // when the focus was elsewhere: the page would jump to its top.
      if (focused.current?.isConnected === false && document.activeElement === document.body) {
        document.querySelector('h1')?.focus();
      }
    },
    [],
  );
  useEffect(
    () => () => {
      if (hadFocus.current) target?.current?.focus();
    },
    [target],
  );
  return (
    <>
      <Alert tone="danger">{text ?? errorText(error)}</Alert>
      <Button
        ref={button}
        variant={variant}
        loading={retry.pending}
        onClick={() => void retry.run()}
      >
        Try again
      </Button>
    </>
  );
}
