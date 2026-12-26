'use client';

import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { Toaster as Sonner } from 'sonner';
import { Icon } from '../icon';
import { Spinner } from './spinner';

const PHONE = '(max-width: 767px)';

function onPhoneChange(changed: () => void): () => void {
  const query = matchMedia(PHONE);
  query.addEventListener('change', changed);
  return () => {
    query.removeEventListener('change', changed);
  };
}

/**
 * The place toasts appear: bottom right on a desktop, top on a phone (design.md 6.8). Mount it
 * once, in the root layout, and raise toasts with `toast` from `sonner`.
 */
export function Toaster() {
  const phone = useSyncExternalStore(
    onPhoneChange,
    () => matchMedia(PHONE).matches,
    () => false,
  );
  return (
    <Sonner
      position={phone ? 'top-center' : 'bottom-right'}
      // The library names its own font on the toaster.
      style={{ fontFamily: 'var(--font-sans)' }}
      // The library's own look is off: its rules would beat the classes below.
      toastOptions={{
        unstyled: true,
        classNames: {
          toast:
            'flex w-full items-start gap-2 rounded-md bg-popover p-4 text-body text-popover-foreground shadow-elevation-3',
          description: 'text-caption text-muted-foreground',
        },
      }}
      icons={{
        success: <Icon icon={CircleCheck} className="text-state-success" />,
        info: <Icon icon={Info} className="text-state-info" />,
        warning: <Icon icon={TriangleAlert} className="text-state-warning" />,
        error: <Icon icon={CircleAlert} className="text-state-danger" />,
        loading: <Spinner />,
      }}
    />
  );
}
