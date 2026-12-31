import type { Metadata } from 'next';
import { Members } from './members';

export const metadata: Metadata = { title: 'Workspace members · Workaholyx' };

export default function WorkspaceMembersPage() {
  return <Members />;
}
