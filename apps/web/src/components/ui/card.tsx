import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';

export function Card({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'flex flex-col gap-3.5 rounded-card bg-card p-4 text-card-foreground shadow-elevation-1',
        className,
      )}
      {...props}
    />
  );
}
