import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { WorkspacePage } from './workspace';

// Without the name: the server does not know who asks, and must not say that the ID exists.
export const metadata: Metadata = { title: 'Workspace · Workaholyx' };

export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return <WorkspacePage>{children}</WorkspacePage>;
}
