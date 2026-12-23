import type { Metadata } from 'next';
import { connection } from 'next/server';
import type { ReactNode } from 'react';

export const metadata: Metadata = { title: 'Workaholyx' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Renders every page per request, the 404 page included: a page built ahead of time has no
  // nonce, so the policy would block its scripts.
  await connection();
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
