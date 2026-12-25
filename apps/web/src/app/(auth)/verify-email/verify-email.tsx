'use client';

import { EmailedLink } from '../../../components/emailed-link';
import { TextLink } from '../../../components/text-link';
import { Alert } from '../../../components/ui/alert';
import { Button } from '../../../components/ui/button';
import { request } from '../../../lib/api/client';
import { errorText } from '../../../lib/api/errors';
import { spendLink } from '../../../lib/emailed-token';
import { useAction } from '../../../lib/forms/use-form';
import { refreshSession } from '../../../lib/session/session';

// The home page sends everyone on: to the sign-in, to the page that sends a new email, or nowhere.
const NEXT = <TextLink href="/">Continue</TextLink>;

export function VerifyEmail() {
  return (
    <EmailedLink
      path="/verify-email"
      title="Verify your email"
      used={{
        title: 'Email verified',
        content: (
          <>
            <p>The email address this link was sent to is verified.</p>
            {NEXT}
          </>
        ),
      }}
      invalid={
        <>
          <p>
            It may have expired or been used already. If your email address is not verified yet,
            continue to get a new email.
          </p>
          {NEXT}
        </>
      }
    >
      {(token) => <Verify token={token} />}
    </EmailedLink>
  );
}

function Verify({ token }: { token: string }) {
  const verify = useAction(async () => {
    await spendLink(() => request('POST', '/auth/email-verification/confirm', { body: { token } }));
    // The address can be that of the person who is signed in here.
    await refreshSession();
  });
  return (
    <>
      <p>Verify the email address this link was sent to.</p>
      {verify.failure !== undefined && <Alert tone="danger">{errorText(verify.failure)}</Alert>}
      <Button size="lg" loading={verify.pending} onClick={() => void verify.run()}>
        Verify email
      </Button>
    </>
  );
}
