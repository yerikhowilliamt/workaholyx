import type { Metadata } from 'next';
import { connection } from 'next/server';
import { PageHeading } from '../../../components/page-heading';
import { googleClientId } from '../../../lib/security-headers';
import { AccountSettings } from './account-settings';

export const metadata: Metadata = { title: 'Settings · Workaholyx' };

export default async function SettingsPage() {
  await connection();
  return (
    <>
      <PageHeading className="text-display-lg">Settings</PageHeading>
      <AccountSettings googleAvailable={googleClientId() !== undefined} />
    </>
  );
}
