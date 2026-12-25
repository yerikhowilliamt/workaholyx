import type { Metadata } from 'next';
import { PageHeading } from '../../../components/page-heading';
import { RegisterForm } from './register-form';

export const metadata: Metadata = { title: 'Create an account · Workaholyx' };

export default function RegisterPage() {
  return (
    <>
      <PageHeading className="text-display-xl">Create an account</PageHeading>
      <RegisterForm />
    </>
  );
}
