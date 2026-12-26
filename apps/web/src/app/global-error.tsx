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

/** A ref that never changes, so the focus moves once: when the page appears. */
const focusOnMount = (node: HTMLElement | null) => {
  node?.focus();
};

export default function GlobalError() {
  // The script of the root layout's head does not run for this document.
  useLayoutEffect(applyStoredTheme);
  return (
    <html lang="en" className={figtree.variable}>
      <body>
        <title>Something went wrong · Workaholyx</title>
        <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-gutter text-center">
          <h1 ref={focusOnMount} tabIndex={-1} className="text-display-md">
            Something went wrong
          </h1>
          <p className="text-body-lg text-muted-foreground">This page could not be shown.</p>
          {/* A full load, not Next's retry(): only a document from the server runs the script that
              sets the theme and hands over the nonce. */}
          <Button
            onClick={() => {
              window.location.reload();
            }}
          >
            Try again
          </Button>
        </main>
      </body>
    </html>
  );
}
