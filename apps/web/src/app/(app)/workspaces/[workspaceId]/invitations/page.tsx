import type { Metadata } from 'next';
import { Invitations } from './invitations';

export const metadata: Metadata = { title: 'Workspace invitations · Workaholyx' };

export default function WorkspaceInvitationsPage() {
  return <Invitations />;
}
