'use client';

import { type ComponentProps, useEffect, useRef } from 'react';
import { cn } from '../lib/cn';

/**
 * The heading of a page. It takes the focus when the page shows, because a change of page without
 * a load leaves the focus on nothing and tells a screen reader nothing.
 */
export function PageHeading({ className, ...props }: ComponentProps<'h1'>) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  // No ring: a heading is no control, and nothing can be done with it.
  return <h1 ref={ref} tabIndex={-1} className={cn('outline-none', className)} {...props} />;
}
