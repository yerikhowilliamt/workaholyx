import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { OrganizationPage } from './organization';

// Without the name: the server does not know who asks, and must not say that the ID exists.
export const metadata: Metadata = { title: 'Organization · Workaholyx' };

export default function OrganizationLayout({ children }: { children: ReactNode }) {
  return <OrganizationPage>{children}</OrganizationPage>;
}
