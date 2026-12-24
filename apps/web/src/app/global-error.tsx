'use client';

// Replaces the error page of Next.js, whose <style> has no nonce and breaks the policy. It takes
// the place of the root layout, so it brings its own document, styles, font and theme.

import { Figtree } from 'next/font/google';
import { useLayoutEffect } from 'react';
import { Button } from '../components/ui/button';
import { applyStoredTheme } from '../lib/theme';
import './globals.css';

const figtree = Figtree({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  display: 'swap',
  variable: '--font-figtree',
});

export default function GlobalError({ retry }: { retry: () => void }) {
  // The script of the root layout's head does not run for this document.
  useLayoutEffect(applyStoredTheme);
  return (
    <html lang="en" className={figtree.variable}>
      <body>
        <title>Something went wrong · Workaholyx</title>
        <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-gutter text-center">
          <h1 className="text-display-md">Something went wrong</h1>
          <p className="text-body-lg text-muted-foreground">This page could not be shown.</p>
          <Button onClick={retry}>Try again</Button>
        </main>
      </body>
    </html>
  );
}
