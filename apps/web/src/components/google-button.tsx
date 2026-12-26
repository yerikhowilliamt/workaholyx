'use client';

import { currentUserSchema } from '@workaholyx/contracts';
import { usePathname, useSearchParams } from 'next/navigation';
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from 'react';
import { request } from '../lib/api/client';
import { explain } from '../lib/api/errors';
import {
  documentFits,
  type GoogleLabel,
  loadGoogle,
  rememberClientId,
  shouldReload,
  showGoogleButton,
} from '../lib/google';
import { startSession, useSession } from '../lib/session/session';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

/** Loads this page as a document of its own, which gets the policy Google's button needs. */
export function useLoadPage(): () => void {
  const pathname = usePathname();
  const query = useSearchParams().toString();
  return () => {
    window.location.replace(query === '' ? pathname : `${pathname}?${query}`);
  };
}

/**
 * Around a page for signed-out people. The router brings most of them there without a load, so the
 * page is loaded again before its form shows; see `shouldReload`.
 */
export function GooglePage({
  clientId,
  children,
}: {
  clientId: string | undefined;
  children: ReactNode;
}) {
  const signedOut = useSession().status === 'signed-out';
  const reload = shouldReload(usePathname()) && signedOut && clientId !== undefined;
  const loadPage = useEffectEvent(useLoadPage());
  useEffect(() => {
    if (clientId !== undefined) rememberClientId();
  }, [clientId]);
  useEffect(() => {
    if (reload) loadPage();
  }, [reload]);
  return reload ? <Spinner aria-label="Loading" /> : children;
}

/** Google's own button. `onToken` gets an ID token: send it at once and keep it nowhere. */
export function GoogleButton({
  clientId,
  nonce,
  label,
  whenFailed,
  onToken,
}: {
  clientId: string;
  nonce?: string;
  label: GoogleLabel;
  /** What to do when Google's script does not load. */
  whenFailed: string;
  onToken: (idToken: string) => void;
}) {
  const place = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'shown' | 'failed'>('loading');
  const receive = useEffectEvent(onToken);
  useEffect(() => {
    let gone = false;
    let remove: (() => void) | undefined;
    loadGoogle().then(
      (google) => {
        if (gone || place.current === null) return;
        remove = showGoogleButton(google, place.current, { clientId, nonce, label }, (idToken) => {
          receive(idToken);
        });
        setState('shown');
      },
      () => {
        if (!gone) setState('failed');
      },
    );
    return () => {
      gone = true;
      remove?.();
    };
  }, [clientId, nonce, label]);
  return (
    <>
      {state === 'loading' && <Spinner aria-label="Loading Google" />}
      {state === 'failed' && <Alert tone="warning">{whenFailed}</Alert>}
      {/* Google's frame is light; in a dark page the browser would paint a white box behind it. */}
      <div ref={place} className="flex justify-center scheme-light" />
    </>
  );
}

const TEXTS = {
  INVALID_CREDENTIALS: 'Google could not confirm who you are. Please try again.',
  EMAIL_ALREADY_REGISTERED:
    'An account with this email address already exists. Sign in with your password first, then link Google in the settings.',
  NOT_FOUND: 'Google sign-in is not available right now. Use your email address and password.',
};

/** The Google part below a sign-in or registration form, whose `run` sends the token. */
export function GoogleSignIn({
  clientId,
  label,
  run,
}: {
  clientId: string | undefined;
  label: GoogleLabel;
  run: (action: () => Promise<void>) => Promise<void>;
}) {
  const loadPage = useLoadPage();
  if (clientId === undefined) return null;
  return (
    <>
      <p className="text-center text-muted-foreground">or</p>
      {documentFits() ? (
        <GoogleButton
          clientId={clientId}
          label={label}
          whenFailed="Google could not be loaded. Use your email address and password, or reload the page to try again."
          onToken={(idToken) => {
            void run(async () => {
              startSession(
                await request('POST', '/auth/google', {
                  body: { idToken },
                  schema: currentUserSchema,
                }).catch(explain(TEXTS)),
              );
            });
          }}
        />
      ) : (
        <Button variant="secondary" size="lg" onClick={loadPage}>
          Continue with Google
        </Button>
      )}
    </>
  );
}
