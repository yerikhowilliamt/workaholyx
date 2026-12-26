import type { ReactNode } from 'react';
import { Wordmark } from '../../components/wordmark';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-6 px-gutter py-12">
      <Wordmark />
      {children}
    </main>
  );
}
