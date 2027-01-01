import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { BoardPage } from './board';

// Without the name: the server does not know who asks, and must not say that the ID exists.
export const metadata: Metadata = { title: 'Board · Workaholyx' };

export default function BoardLayout({ children }: { children: ReactNode }) {
  return <BoardPage>{children}</BoardPage>;
}
