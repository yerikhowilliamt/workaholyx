'use client';

import { useState } from 'react';
import { Alert } from '../../../components/ui/alert';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { request } from '../../../lib/api/client';
import { ApiError, errorText } from '../../../lib/api/errors';
import { useAction } from '../../../lib/forms/use-form';
import { RequireSession } from '../../../lib/session/require-session';
import { currentSession, refreshSession, signOut } from '../../../lib/session/session';

export function CheckEmail() {
  return (
    <RequireSession audience="unverified">
      {({ email }) => <Unverified email={email} />}
    </RequireSession>
  );
}

function Unverified({ email }: { email: string }) {
  const [sent, setSent] = useState(false);
  // Only the result of the last action shows: an older one would explain the wrong button.
  const [last, setLast] = useState<'resend' | 'leave'>('resend');
  const resend = useAction(async () => {
    setSent(false);
    try {
      await request('POST', '/me/email-verification');
      setSent(true);
    } catch (error) {
      // Verified on another device: the session says so once it is read again, and the page moves on.
      if (!(error instanceof ApiError) || error.code !== 'EMAIL_ALREADY_VERIFIED') throw error;
      await refreshSession();
      if (currentSession().status === 'unverified') throw error;
    }
  });
  const leave = useAction(signOut);
  const { failure } = last === 'resend' ? resend : leave;
  return (
    <Card>
      <p className="text-body-lg wrap-anywhere">
        Open the link we sent to <strong className="font-medium">{email}</strong> to verify your
        address, then come back to this page.
      </p>
      <p className="text-muted-foreground">
        No email? Look in your spam folder, or ask for a new one.
      </p>
      {sent && last === 'resend' && <Alert tone="success">A new email is on its way.</Alert>}
      {failure !== undefined && <Alert tone="danger">{errorText(failure)}</Alert>}
      <div className="flex flex-wrap gap-2">
        <Button
          loading={resend.pending}
          onClick={() => {
            setLast('resend');
            void resend.run();
          }}
        >
          Send a new email
        </Button>
        <Button
          variant="secondary"
          loading={leave.pending}
          onClick={() => {
            setLast('leave');
            void leave.run();
          }}
        >
          Sign out
        </Button>
      </div>
    </Card>
  );
}
