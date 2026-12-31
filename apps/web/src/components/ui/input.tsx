import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';

/** What every control of design.md 6.3 looks like, apart from its height. */
export const CONTROL = cn(
  'w-full min-w-0 rounded-sm border border-input bg-card px-3 text-body text-foreground motion-fast transition-colors placeholder:text-tertiary max-md:text-body-lg',
  'hover:border-tertiary focus:border-primary',
  'aria-invalid:border-state-danger aria-invalid:hover:border-state-danger',
  'disabled:border-border disabled:bg-surface-column disabled:text-disabled disabled:hover:border-border',
);

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn(CONTROL, 'h-9 max-md:h-11', className)} {...props} />;
}
