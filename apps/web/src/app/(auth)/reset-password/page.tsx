import type { Metadata } from 'next';
import { ResetPassword } from './reset-password';

export const metadata: Metadata = { title: 'Choose a new password · Workaholyx' };

export default function ResetPasswordPage() {
  return <ResetPassword />;
}
