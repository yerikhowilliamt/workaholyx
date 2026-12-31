import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';
import { CONTROL } from './input';

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      className={cn(CONTROL, 'resize-y py-2', className)}
      // Four lines with the padding and the border: a person can make it taller, not smaller.
      style={{ minHeight: 'calc(4lh + 1rem + 2px)' }}
      {...props}
    />
  );
}
