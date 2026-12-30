import type { Metadata } from 'next';
import { WorkspaceSettings } from './workspace-settings';

export const metadata: Metadata = { title: 'Workspace settings · Workaholyx' };

export default function WorkspaceSettingsPage() {
  return <WorkspaceSettings />;
}
