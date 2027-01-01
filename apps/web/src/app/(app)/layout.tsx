import type { ReactNode } from 'react';
import { TopNavigation } from '../../components/top-navigation';

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh">
      <TopNavigation />
      {/* A board takes the whole width and starts closer to the bar (design.md 4.4, 6.6). */}
      <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-gutter py-12 has-data-board:max-w-none has-data-board:pt-7">
        {children}
      </main>
    </div>
  );
}
