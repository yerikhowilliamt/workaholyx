'use client';

import { useState } from 'react';
import { Alert } from '../components/ui/alert';
import { Button } from '../components/ui/button';
import { Spinner } from '../components/ui/spinner';
import { errorText } from '../lib/api/errors';
import { refreshSession, type Session, signOut, useSession } from '../lib/session/session';

export default function HomePage() {
  const session = useSession();
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-gutter text-center">
      <h1 className="text-display-md">Workaholyx</h1>
      <Account session={session} />
    </main>
  );
}

function Account({ session }: { session: Session }) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const run = async (action: () => Promise<void>) => {
    setPending(true);
    setFailure(undefined);
    await action().catch(setFailure);
    setPending(false);
  };

  if (session.status === 'loading') return <Spinner aria-label="Loading" />;
  if (session.status === 'signed-out') return <p className="text-body-lg">You are signed out.</p>;
  if (session.status === 'unreachable') {
    return (
      <>
        <Alert tone="danger">{errorText(session.error)}</Alert>
        <Button loading={pending} onClick={() => void run(refreshSession)}>
          Try again
        </Button>
      </>
    );
  }
  return (
    <>
      <p className="text-body-lg">{session.user.name}</p>
      {session.status === 'unverified' && <p>Your email address is not verified yet.</p>}
      {failure !== undefined && <Alert tone="danger">{errorText(failure)}</Alert>}
      <Button variant="secondary" loading={pending} onClick={() => void run(signOut)}>
        Sign out
      </Button>
    </>
  );
}
