import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { Spinner } from './spinner';

// The disabled look is kept off a loading button: its label stays as readable as before.
const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-full whitespace-nowrap select-none motion-fast transition motion-safe:enabled:active:scale-98 enabled:cursor-pointer disabled:not-aria-busy:text-disabled',
  {
    variants: {
      variant: {
        primary:
          'bg-primary text-primary-foreground enabled:hover:bg-accent-hover enabled:active:bg-accent-hover disabled:not-aria-busy:bg-foreground/4 disabled:not-aria-busy:shadow-elevation-0',
        secondary:
          'bg-foreground/5 text-foreground shadow-raised enabled:hover:bg-foreground/9 enabled:active:bg-foreground/9 disabled:not-aria-busy:bg-foreground/4 disabled:not-aria-busy:shadow-elevation-0',
        ghost: 'text-muted-foreground enabled:hover:bg-accent enabled:hover:text-foreground',
        destructive:
          'border border-state-danger text-state-danger enabled:hover:bg-state-danger-tint disabled:not-aria-busy:border-border',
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
    loading?: boolean;
  };

export function Button({
  className,
  variant,
  size,
  icon,
  loading = false,
  disabled,
  type = 'button',
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled === true || loading}
      aria-busy={loading || undefined}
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
