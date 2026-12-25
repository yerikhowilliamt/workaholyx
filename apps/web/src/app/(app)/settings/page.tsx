import type { Metadata } from 'next';
import { PageHeading } from '../../../components/page-heading';
import { AccountSettings } from './account-settings';

export const metadata: Metadata = { title: 'Settings · Workaholyx' };

export default function SettingsPage() {
  return (
    <>
      <PageHeading className="text-display-lg">Settings</PageHeading>
      <AccountSettings />
    </>
  );
}
