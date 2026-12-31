'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '../lib/cn';

/** The pages of one organization or workspace, as segmented links (design.md 6.11). */
export function Sections({
  label,
  items,
}: {
  /** Tells a screen reader what these links are for. */
  label: string;
  items: readonly { readonly href: string; readonly text: string }[];
}) {
  // An ID in the address can be written in capitals.
  const pathname = usePathname().toLowerCase();
  return (
    <nav aria-label={label}>
      <ul className="flex w-fit max-w-full overflow-x-auto rounded-full bg-foreground/5 p-1">
        {items.map(({ href, text }) => (
          <li key={href}>
            <Link
              href={href}
              aria-current={pathname === href ? 'page' : undefined}
              className={cn(
                'flex h-8 items-center rounded-full px-3 text-body font-medium whitespace-nowrap max-md:h-11',
                pathname === href
                  ? 'bg-card text-foreground shadow-elevation-1'
                  : 'text-muted-foreground motion-fast transition-colors hover:text-foreground',
              )}
            >
              {text}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
