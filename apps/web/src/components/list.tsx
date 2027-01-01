'use client';

import Link from 'next/link';
import { type ReactNode, useLayoutEffect, useRef } from 'react';
import { cn } from '../lib/cn';
import { isLeftAt, useAction } from '../lib/forms/use-form';
import type { PagedList } from '../lib/query/use-list';
import { ReadFailure } from '../lib/session/require-session';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

/**
 * A paged list in every state it can have (design.md 6.11). The children make the `<Row>` of an
 * item:
 *
 *   <List label="Organizations" list={useList(…)} empty={…}>
 *     {({ id, name }) => <Row key={id} name={name} />}
 *   </List>
 */
export function List<Item>({
  label,
  list: { items, error, hasMore, more, again },
  empty,
  children,
}: {
  label: string;
  list: PagedList<Item>;
  empty: ReactNode;
  children: (item: Item) => ReactNode;
}) {
  const rows = useRef<HTMLUListElement>(null);
  const failure = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // How many rows there were when the person asked for more.
  const before = useRef<number>(undefined);
  const count = items?.length ?? 0;
  const next = useAction(more);
  // Layout effects: an error that goes away moves the focus in an effect of its own, after these.
  useLayoutEffect(() => {
    if (before.current === undefined || (count <= before.current && hasMore)) return;
    // The first new row takes the focus: the button has moved down, or is gone. The last row does
    // when the list turned out to have no more.
    const row = Math.min(before.current, count - 1);
    if (isLeftAt(button.current)) (rows.current?.children[row] as HTMLElement | undefined)?.focus();
    before.current = undefined;
  }, [count, hasMore]);
  useLayoutEffect(() => {
    if (before.current === undefined || error === null) return;
    // The button is below the rows, and the error above them can be out of sight.
    if (isLeftAt(button.current)) failure.current?.focus();
    before.current = undefined;
  }, [error]);
  const isShown = items !== undefined;
  const wasShown = useRef(false);
  useLayoutEffect(() => {
    // A refusal has taken the rows away, and the focus with them.
    if (wasShown.current && !isShown && isLeftAt(null)) failure.current?.focus();
    wasShown.current = isShown;
  }, [isShown]);

  return (
    <>
      {error !== null && (
        <div ref={failure} tabIndex={-1} className="flex flex-col gap-4 outline-none">
          <ReadFailure error={error} again={again} variant="secondary" />
        </div>
      )}
      {items === undefined && error === null && <Spinner aria-label="Loading" />}
      {items?.length === 0 && empty}
      {items !== undefined && count > 0 && (
        <ul
          ref={rows}
          aria-label={label}
          className="rounded-md bg-card text-card-foreground shadow-elevation-1"
        >
          {items.map(children)}
        </ul>
      )}
      {hasMore && (
        <Button
          ref={button}
          variant="secondary"
          className="self-start"
          loading={next.pending}
          onClick={() => {
            before.current = count;
            void next.run();
          }}
        >
          Load more
        </Button>
      )}
    </>
  );
}

/** One item of a `<List>`. With `href` the name is a link and the whole row its target. */
export function Row({
  name,
  description,
  href,
  meta,
  wholeName = false,
  children,
}: {
  name: string;
  /** A line under the name; null for a thing that can have one and has none. */
  description?: string | null;
  href?: string | undefined;
  /** What a person should know about it besides its name, for example a role. */
  meta?: ReactNode;
  /** Beside each other, the name wraps at its spaces, and what follows before a word of it does. */
  wholeName?: boolean;
  /** Its chips, then its buttons. */
  children?: ReactNode;
}) {
  const title = (
    <span
      className={`min-w-0 text-title-sm wrap-anywhere ${wholeName ? 'md:min-w-auto md:max-w-1/2 md:wrap-break-word' : ''}`}
    >
      {href === undefined ? (
        name
      ) : (
        <Link href={href} className="after:absolute after:inset-0">
          {name}
        </Link>
      )}
    </span>
  );
  return (
    <li
      tabIndex={-1}
      className={cn(
        'relative flex flex-col gap-1 border-border px-4 py-3 not-first:border-t first:rounded-t-md last:rounded-b-md md:flex-row md:items-center md:gap-3',
        // Only a row that opens something lights up (design.md 6.11), whatever else it holds.
        href !== undefined && 'hover:bg-accent',
      )}
    >
      {description === undefined ? (
        title
      ) : (
        <div className="min-w-0 flex-1">
          {title}
          {description !== null && (
            <p className="line-clamp-2 text-label font-normal wrap-anywhere text-muted-foreground">
              {description}
            </p>
          )}
        </div>
      )}
      {meta !== undefined && (
        <span className="shrink-0 text-label text-muted-foreground">{meta}</span>
      )}
      {children}
    </li>
  );
}
