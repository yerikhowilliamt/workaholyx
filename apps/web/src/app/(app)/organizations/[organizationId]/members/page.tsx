import type { Metadata } from 'next';
import { Members } from './members';

export const metadata: Metadata = { title: 'Organization members · Workaholyx' };

export default function OrganizationMembersPage() {
  return <Members />;
}
