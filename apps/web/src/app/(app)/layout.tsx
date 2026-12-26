import type { ReactNode } from 'react';
import { TopNavigation } from '../../components/top-navigation';

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh pt-3 md:pt-3.5">
      <TopNavigation />
      <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-gutter py-12">
        {children}
      </main>
    </div>
  );
}
