import type { ReactNode } from 'react';
import { Alert } from './ui/alert';

/**
 * What went wrong with a form as a whole, above its fields. `useForm` moves the focus here, unless
 * the person has gone elsewhere meanwhile.
 */
export function FormError({ error, action }: { error: string | undefined; action?: ReactNode }) {
  if (error === undefined) return null;
  return (
    <div data-form-error tabIndex={-1} className="outline-none">
      <Alert tone="danger" action={action}>
        {error}
      </Alert>
    </div>
  );
}
