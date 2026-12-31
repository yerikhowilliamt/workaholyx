import { ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';
import { Icon } from '../icon';
import { CONTROL } from './input';

/** The browser's own select with the look of an input (design.md 6.3). The open list is its own. */
export function Select({ className, ...props }: ComponentProps<'select'>) {
  return (
    <span className="relative block">
      <select
        className={cn(CONTROL, 'h-9 appearance-none pr-10 max-md:h-11', className)}
        {...props}
      />
      <Icon
        icon={ChevronDown}
        className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground"
      />
    </span>
  );
}
