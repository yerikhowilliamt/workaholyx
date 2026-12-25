import type { Metadata } from 'next';
import { PageHeading } from '../../../components/page-heading';
import { SignInForm } from './sign-in-form';

export const metadata: Metadata = { title: 'Sign in · Workaholyx' };

export default function SignInPage() {
  return (
    <>
      <PageHeading className="text-display-xl">Sign in</PageHeading>
      <SignInForm />
    </>
  );
}
