'use client';

import { useSyncExternalStore } from 'react';
import { clientEvents, isClientOutdated } from '../lib/api/client';
import { Alert } from './ui/alert';
import { Button } from './ui/button';

function subscribe(listener: () => void): () => void {
  clientEvents.addEventListener('outdated', listener);
  return () => {
    clientEvents.removeEventListener('outdated', listener);
  };
}

/** Stays until the person reloads: a reload would lose what they typed (design.md 5.2). */
export function ClientOutdatedBanner() {
  const outdated = useSyncExternalStore(subscribe, isClientOutdated, () => false);
  if (!outdated) return null;
  return (
    <Alert
      tone="warning"
      banner
      action={
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            window.location.reload();
          }}
        >
          Reload
        </Button>
      }
    >
      A new version is available. Save or copy your draft, then reload.
    </Alert>
  );
}
