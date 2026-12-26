'use client';

import { type CurrentUser, currentUserSchema, googleLinkStartSchema } from '@workaholyx/contracts';
import { useEffect, useRef, useState } from 'react';
import { GoogleButton, useLoadPage } from '../../../../components/google-button';
import { TextLink } from '../../../../components/text-link';
import { Alert } from '../../../../components/ui/alert';
import { Button } from '../../../../components/ui/button';
import { Card } from '../../../../components/ui/card';
import { request } from '../../../../lib/api/client';
import { ApiError, errorText, explain } from '../../../../lib/api/errors';
import { useAction } from '../../../../lib/forms/use-form';
import { documentFits } from '../../../../lib/google';
import { RequireSession } from '../../../../lib/session/require-session';
import { isSamePerson, refreshSession, replaceSession } from '../../../../lib/session/session';

const TEXTS = {
  INVALID_CREDENTIALS: 'Google could not confirm who you are. Please try again.',
  TOKEN_INVALID: 'This took too long. Please start again.',
  NOT_FOUND: 'Linking Google is not available right now.',
};
const UNKNOWN =
  'The result was not shown, so Google may be linked already. Start again to make sure.';

export function GoogleLink({ clientId }: { clientId: string }) {
  return (
    <RequireSession audience="verified">
      {(user) => <Link clientId={clientId} user={user} />}
    </RequireSession>
  );
}

function Link({ clientId, user }: { clientId: string; user: CurrentUser }) {
  // The nonce of the API ties Google's answer to this person. Here only, until it is sent.
  const [nonce, setNonce] = useState<string>();
  const loadPage = useLoadPage();

  // One action for both steps, so that only the last result shows.
  const { pending, failure, run } = useAction((step: () => Promise<void>) => step());
  const alreadyLinked = failure instanceof ApiError && failure.code === 'GOOGLE_ALREADY_LINKED';

  const start = async (): Promise<void> => {
    try {
      const { nonce: started } = await request('POST', '/me/google-link/start', {
        schema: googleLinkStartSchema,
      });
      // Asked after the start: a nonce made for somebody who signed in in another tab is never
      // used, and the API refuses this person's nonce to everyone else. A link cannot be undone.
      if (await isSamePerson(user.id)) setNonce(started);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'GOOGLE_ALREADY_LINKED') {
        await refreshSession();
      }
      explain(TEXTS)(error);
    }
  };
  const link = async (idToken: string): Promise<void> => {
    setNonce(undefined);
    try {
      await replaceSession(() =>
        request('POST', '/me/google-link', { body: { idToken }, schema: currentUserSchema }),
      );
    } catch (error) {
      explain(TEXTS, UNKNOWN)(error);
    }
  };

  const step = user.googleLinked ? 'linked' : nonce !== undefined ? 'google' : 'start';
  const content = useRef<HTMLDivElement>(null);
  const shown = useRef({ step, failure });
  useEffect(() => {
    // What had the focus is gone, or there is an error to read. Not when the page opens.
    const before = shown.current;
    shown.current = { step, failure };
    if (before.step !== step || (failure !== undefined && before.failure !== failure)) {
      content.current?.focus();
    }
  }, [step, failure]);

  return (
    <Card>
      <div ref={content} tabIndex={-1} className="flex flex-col gap-4 outline-none">
        {/* Once Google is linked, a lost answer has lost its meaning. */}
        {failure !== undefined && (step !== 'linked' || alreadyLinked) && (
          <Alert tone="danger">{errorText(failure)}</Alert>
        )}
        {step === 'linked' && (
          <>
            {!alreadyLinked && (
              <Alert tone="success">Google is linked. You can now sign in with it.</Alert>
            )}
            <p>
              <TextLink href="/settings">Back to the settings</TextLink>
            </p>
          </>
        )}
        {step !== 'linked' && (
          <>
            <p className="wrap-anywhere">
              The Google account you choose will open the account of {user.name} ({user.email}). A
              link cannot be removed later.
            </p>
            {nonce === undefined ? (
              <Button
                size="lg"
                loading={pending}
                onClick={documentFits() ? () => void run(start) : loadPage}
              >
                Continue
              </Button>
            ) : (
              <GoogleButton
                clientId={clientId}
                nonce={nonce}
                label="continue_with"
                whenFailed="Google could not be loaded. Reload the page to try again."
                onToken={(idToken) => void run(() => link(idToken))}
              />
            )}
          </>
        )}
      </div>
    </Card>
  );
}
