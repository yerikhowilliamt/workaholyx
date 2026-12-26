import type { Metadata } from 'next';
import { VerifyEmail } from './verify-email';

export const metadata: Metadata = { title: 'Verify your email · Workaholyx' };

export default function VerifyEmailPage() {
  return <VerifyEmail />;
}
