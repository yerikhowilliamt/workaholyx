import type { Metadata } from 'next';
import { PageHeading } from '../../../components/page-heading';
import { ForgotPasswordForm } from './forgot-password-form';

export const metadata: Metadata = { title: 'Reset your password · Workaholyx' };

export default function ForgotPasswordPage() {
  return (
    <>
      <PageHeading className="text-display-xl">Reset your password</PageHeading>
      <ForgotPasswordForm />
    </>
  );
}
