import type { Metadata } from 'next';
import { Figtree } from 'next/font/google';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { Toaster } from '../components/ui/sonner';
import { headScript } from '../lib/theme';
import './globals.css';
import { Providers } from './providers';

const figtree = Figtree({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  display: 'swap',
  variable: '--font-figtree',
});

export const metadata: Metadata = { title: 'Workaholyx' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Renders every page per request, the 404 page included: a page built ahead of time has no
  // nonce, so the policy would block its scripts.
  await connection();
  const policy = (await headers()).get('content-security-policy') ?? '';
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1] ?? '';
  return (
    // The head script sets data-theme before React takes over.
    <html lang="en" className={figtree.variable} suppressHydrationWarning>
      <head>
        {/* The browser hides a nonce attribute from the page, so React sees it empty. */}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: headScript(nonce) }}
        />
      </head>
      <body>
        <Providers>
          {children}
          {/* Inside, so that a toast about one account is gone at once when the account changes. */}
          <Toaster />
        </Providers>
      </body>
    </html>
  );
}
