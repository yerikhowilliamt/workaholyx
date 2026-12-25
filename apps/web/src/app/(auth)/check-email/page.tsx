import type { Metadata } from 'next';
import { PageHeading } from '../../../components/page-heading';
import { CheckEmail } from './check-email';

export const metadata: Metadata = { title: 'Check your email · Workaholyx' };

export default function CheckEmailPage() {
  return (
    <>
      <PageHeading className="text-display-xl">Check your email</PageHeading>
      <CheckEmail />
    </>
  );
}
