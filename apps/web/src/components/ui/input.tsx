import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return (
    <input
      className={cn(
        'h-9 w-full min-w-0 rounded-sm border border-input bg-card px-3 text-body text-foreground motion-fast transition-colors placeholder:text-tertiary max-md:h-11 max-md:text-body-lg',
        'hover:border-tertiary focus:border-primary',
        'aria-invalid:border-state-danger aria-invalid:hover:border-state-danger',
        'disabled:border-border disabled:bg-surface-column disabled:text-disabled disabled:hover:border-border',
        className,
      )}
      {...props}
    />
  );
}
