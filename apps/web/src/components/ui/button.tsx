import { cva, type VariantProps } from 'class-variance-authority';
import Link from 'next/link';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { Spinner } from './spinner';

// The disabled look is kept off a loading button: its label stays as readable as before.
const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-full whitespace-nowrap select-none motion-fast transition motion-safe:enabled:not-aria-busy:active:scale-98 enabled:not-aria-busy:cursor-pointer disabled:not-aria-busy:text-disabled',
  {
    variants: {
      variant: {
        primary:
          'bg-primary text-primary-foreground enabled:not-aria-busy:hover:bg-accent-hover enabled:not-aria-busy:active:bg-accent-hover disabled:not-aria-busy:bg-foreground/4 disabled:not-aria-busy:shadow-elevation-0',
        secondary:
          'bg-foreground/5 text-foreground shadow-raised enabled:not-aria-busy:hover:bg-foreground/9 enabled:not-aria-busy:active:bg-foreground/9 disabled:not-aria-busy:bg-foreground/4 disabled:not-aria-busy:shadow-elevation-0',
        ghost:
          'text-muted-foreground enabled:not-aria-busy:hover:bg-accent enabled:not-aria-busy:hover:text-foreground',
        // The hover ring lies inside the border: it reads as 2px and moves nothing.
        destructive:
          'border border-state-danger bg-state-danger-tint text-state-danger enabled:not-aria-busy:hover:ring-1 enabled:not-aria-busy:hover:ring-state-danger enabled:not-aria-busy:hover:ring-inset enabled:not-aria-busy:active:ring-1 enabled:not-aria-busy:active:ring-state-danger enabled:not-aria-busy:active:ring-inset disabled:not-aria-busy:border-border disabled:not-aria-busy:bg-transparent',
      },
      size: {
        sm: 'h-8 px-3 text-label max-md:min-h-11',
        md: 'h-9 px-4 text-body font-medium max-md:min-h-11',
        lg: 'h-11 px-5 text-body font-medium',
        icon: 'size-9 max-md:size-11',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

// Without an icon the spinner takes its room from the padding, so the width stays the same.
const LOADING_WITHOUT_ICON = {
  sm: 'gap-0.5 px-1',
  md: 'gap-1.5 px-1.5',
  lg: 'gap-1.5 px-2.5',
  icon: '',
} as const;

type ButtonProps = ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    /** A leading icon; the spinner takes its place while `loading`. */
    icon?: ReactNode;
    /** Keeps the focus, ignores clicks and stops the form it would submit. */
    loading?: boolean;
  };

/** A link that starts something and looks like the Primary button (design.md 6.1). */
export function ButtonLink({ className, ...props }: ComponentProps<typeof Link>) {
  return (
    <Link
      className={cn(
        buttonVariants(),
        // The states of the variant are those of a button: a link is never `enabled`.
        'hover:bg-accent-hover active:bg-accent-hover motion-safe:active:scale-98',
        className,
      )}
      {...props}
    />
  );
}

export function Button({
  className,
  variant,
  size,
  icon,
  loading = false,
  onClick,
  type = 'button',
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      aria-busy={loading || undefined}
      // Not `disabled`, which drops the keyboard focus. Preventing the click also stops a submit,
      // by Enter in a field too.
      aria-disabled={loading || undefined}
      onClick={
        loading
          ? (event) => {
              event.preventDefault();
            }
          : onClick
      }
      className={cn(
        buttonVariants({ variant, size }),
        loading && icon === undefined && LOADING_WITHOUT_ICON[size ?? 'md'],
        className,
      )}
      {...props}
    >
      {loading ? <Spinner /> : icon}
      {/* An icon button's child is its icon, which the spinner replaces. */}
      {loading && size === 'icon' ? null : children}
    </button>
  );
}
