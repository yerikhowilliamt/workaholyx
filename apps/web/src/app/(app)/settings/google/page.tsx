import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { PageHeading } from '../../../../components/page-heading';
import { googleClientId } from '../../../../lib/security-headers';
import { GoogleLink } from './google-link';

export async function generateMetadata(): Promise<Metadata> {
  await connection();
  // The 404 page keeps the title of the app.
  return googleClientId() === undefined ? {} : { title: 'Link Google · Workaholyx' };
}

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
