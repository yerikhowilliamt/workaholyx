'use client';

import { PageHeading } from '../components/page-heading';
import { Alert } from '../components/ui/alert';
import { Button } from '../components/ui/button';
import { errorText } from '../lib/api/errors';
import { useAction } from '../lib/forms/use-form';
import { RequireSession } from '../lib/session/require-session';
import { signOut } from '../lib/session/session';

export default function HomePage() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-gutter text-center">
      <PageHeading className="text-display-md">Workaholyx</PageHeading>
      <RequireSession audience="verified">{({ name }) => <Account name={name} />}</RequireSession>
    </main>
  );
}

function Account({ name }: { name: string }) {
  const { pending, failure, run } = useAction(signOut);
  return (
    <>
      <p className="text-body-lg wrap-anywhere">{name}</p>
      {failure !== undefined && <Alert tone="danger">{errorText(failure)}</Alert>}
      <Button variant="secondary" loading={pending} onClick={() => void run()}>
        Sign out
      </Button>
    </>
  );
}
