import type { Metadata } from 'next';
import { connection } from 'next/server';
import { GooglePage } from '../../../components/google-button';
import { PageHeading } from '../../../components/page-heading';
import { googleClientId } from '../../../lib/security-headers';
import { SignInForm } from './sign-in-form';

export const metadata: Metadata = { title: 'Sign in · Workaholyx' };

export default async function SignInPage() {
  await connection();
  const clientId = googleClientId();
  return (
    <>
      <PageHeading className="text-display-xl">Sign in</PageHeading>
      <GooglePage clientId={clientId}>
        <SignInForm googleClientId={clientId} />
      </GooglePage>
    </>
  );
}
