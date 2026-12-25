import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { PageHeading } from '../../../../components/page-heading';
import { googleClientId } from '../../../../lib/security-headers';
import { GoogleLink } from './google-link';

export const metadata: Metadata = { title: 'Link Google · Workaholyx' };

export default async function GoogleLinkPage() {
  await connection();
  const clientId = googleClientId();
  if (clientId === undefined) notFound();
  return (
    <>
      <PageHeading className="text-display-lg">Link Google</PageHeading>
      <GoogleLink clientId={clientId} />
    </>
  );
}
