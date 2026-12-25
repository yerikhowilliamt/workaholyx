import Link from 'next/link';
import type { ComponentProps } from 'react';

/** A link in or beside text, large enough for a finger. */
export function TextLink(props: Omit<ComponentProps<typeof Link>, 'className'>) {
  return (
    <Link
      className="inline-flex min-h-11 min-w-11 items-center text-foreground underline"
      {...props}
    />
  );
}
