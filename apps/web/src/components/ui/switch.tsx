import { Switch as Primitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';

/**
 * For a setting that is saved at once (design.md 6.3): give it `checked` and `onCheckedChange`.
 * `disabled` drops the keyboard focus, so it is not for the time a change is under way.
 */
export function Switch({ className, ...props }: ComponentProps<typeof Primitive.Root>) {
  return (
    // As tall as a finger on a phone; the track inside keeps its size.
    <Primitive.Root
      className={cn(
        'group flex w-11 items-center rounded-full disabled:cursor-default max-md:h-11',
        className,
      )}
      {...props}
    >
      <span
        className={cn(
          'flex h-6 w-11 items-center rounded-full border border-input bg-card px-1 motion-fast transition-colors',
          // Only while enabled, or these would win over the look of a disabled switch.
          'group-enabled:group-data-[state=checked]:border-primary group-enabled:group-data-[state=checked]:bg-primary',
          'group-disabled:border-border group-disabled:bg-surface-column',
        )}
      >
        <Primitive.Thumb
          className={cn(
            'size-4 rounded-full bg-muted-foreground motion-fast transition-transform',
            'data-[state=checked]:translate-x-4.5 group-enabled:data-[state=checked]:bg-primary-foreground',
            'data-disabled:bg-disabled',
          )}
        />
      </span>
    </Primitive.Root>
  );
}
