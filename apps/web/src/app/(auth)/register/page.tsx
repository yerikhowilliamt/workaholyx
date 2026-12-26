import type { Metadata } from 'next';
import { connection } from 'next/server';
import { GooglePage } from '../../../components/google-button';
import { PageHeading } from '../../../components/page-heading';
import { googleClientId } from '../../../lib/security-headers';
import { RegisterForm } from './register-form';

export const metadata: Metadata = { title: 'Create an account · Workaholyx' };

export default async function RegisterPage() {
  await connection();
  const clientId = googleClientId();
  return (
    <>
      <PageHeading className="text-display-xl">Create an account</PageHeading>
      <GooglePage clientId={clientId}>
        <RegisterForm googleClientId={clientId} />
      </GooglePage>
    </>
  );
}
