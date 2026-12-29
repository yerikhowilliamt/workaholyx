import type { Metadata } from 'next';
import { Invitations } from './invitations';

export const metadata: Metadata = { title: 'Organization invitations · Workaholyx' };

export default function OrganizationInvitationsPage() {
  return <Invitations />;
}
