'use client';

import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ClientOutdatedBanner } from '../components/client-outdated-banner';
import { createQueryClient } from '../lib/query/keys';
import { useGeneration, watchSession } from '../lib/session/session';
import { watchTheme } from '../lib/theme';

/**
 * Keeps the session and gives each generation its own cache and its own component state: with a
 * new key React drops everything the old account's page held.
 */
export function Providers({ children }: { children: ReactNode }) {
  useEffect(watchSession, []);
  useEffect(watchTheme, []);
  const { id, signal } = useGeneration();
  return (
    <>
      <ClientOutdatedBanner />
      <GenerationCache key={id} signal={signal}>
        {children}
      </GenerationCache>
    </>
  );
}

function GenerationCache({ signal, children }: { signal: AbortSignal; children: ReactNode }) {
  const [client] = useState(createQueryClient);
  useEffect(() => {
    // The cache's timers would hold the old account's data for minutes, and the toast library
    // keeps its toasts outside React and shows them again in the next account's page. Not on
    // unmount: React's development mode unmounts every component once for a test.
    const clear = () => {
      client.clear();
      toast.dismiss();
    };
    signal.addEventListener('abort', clear);
    return () => {
      signal.removeEventListener('abort', clear);
    };
  }, [client, signal]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
