// A popover with the look of a menu (design.md 6.5), above its trigger unless `side` says otherwise.
// It is not modal: the page around it stays usable.
'use client';

import { Popover as Primitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';

export const Popover = Primitive.Root;
export const PopoverTrigger = Primitive.Trigger;

export function PopoverContent({ className, ...props }: ComponentProps<typeof Primitive.Content>) {
  return (
    <Primitive.Portal>
      <Primitive.Content
        side="top"
        sideOffset={8}
        collisionPadding={8}
        className={cn(
          'z-50 max-h-popover-room rounded-md bg-popover p-1.5 text-popover-foreground shadow-elevation-3 motion-base data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
          className,
        )}
        {...props}
      />
    </Primitive.Portal>
  );
}
