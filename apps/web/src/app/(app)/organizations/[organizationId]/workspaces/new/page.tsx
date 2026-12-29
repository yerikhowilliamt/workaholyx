import type { Metadata } from 'next';
import { CreateWorkspace } from './create-workspace';

export const metadata: Metadata = { title: 'New workspace · Workaholyx' };

// The heading is the organization layout's, which knows the organization's name.
export default function NewWorkspacePage() {
  return <CreateWorkspace />;
}
