// Finds a card of the board by its title (FR-26), in what the board has already read.
'use client';

import { Search as SearchIcon } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { cn } from '../../lib/cn';
import { Icon } from '../icon';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Tooltip } from '../ui/tooltip';
import { useBoard } from './board-context';

type LinkOf = (id: string) => { readonly href: string; readonly open: () => void };

function onResize(changed: () => void) {
  window.addEventListener('resize', changed);
  return () => {
    window.removeEventListener('resize', changed);
  };
}

/**
 * Whether the dock stands in the header. The style sheet decides at which height (`short:`), so it
 * is asked, and the height is not written a second time.
 */
function isInHeader(): boolean {
  const dock = document.querySelector('[data-dock]');
  return dock !== null && getComputedStyle(dock).position === 'static';
}

/** A title is matched by the words it shows, however its accents and spaces were put in. */
const plain = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').toLowerCase();

export function Search({ linkOf }: { linkOf: LinkOf }) {
  const [open, setOpen] = useState(false);
  const chosen = useRef(false);
  // In the header there is no room above the button.
  const below = useSyncExternalStore(onResize, isInHeader, () => false);
  useEffect(() => {
    // Moved into the header of a scrolled board, the button and its search would be out of sight.
    if (open) document.querySelector('[data-search]')?.scrollIntoView({ block: 'nearest' });
  }, [open, below]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip label="Search cards">
        <PopoverTrigger asChild>
          <Button
            variant={open ? 'secondary' : 'ghost'}
            size="icon"
            aria-label="Search cards"
            // Where the focus goes when the card that was open is not on the board.
            data-search
            className="size-11"
          >
            <Icon icon={SearchIcon} size={20} />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        aria-label="Search cards"
        side={below ? 'bottom' : 'top'}
        // In the header the button is beside an open card: from its right edge the popover stays clear.
        align={below ? 'end' : 'center'}
        // 12px from the dock; the floating one has 6px of its own around the button.
        sideOffset={below ? 12 : 18}
        // The input stays by the button, so that it does not move while results arrive. It is first
        // for the keyboard also where the results stand above it.
        className={cn('flex w-popover', below ? 'flex-col' : 'flex-col-reverse')}
        onCloseAutoFocus={(event) => {
          // Closed by Escape or the button, the focus goes back to the button.
          if (!chosen.current) return;
          chosen.current = false;
          event.preventDefault();
          // The panel of another card takes the focus by itself; the one already open does not.
          document.querySelector<HTMLElement>('[role="dialog"] h2')?.focus();
        }}
      >
        <Found
          linkOf={linkOf}
          below={below}
          choose={() => {
            chosen.current = true;
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** The input and what it finds. What is typed goes when the popover is closed. */
function Found({ linkOf, below, choose }: { linkOf: LinkOf; below: boolean; choose: () => void }) {
  // Every card of the snapshot, cancelled ones too, and never only those on the screen.
  const { columns } = useBoard();
  const [typed, setTyped] = useState('');
  const term = plain(typed).trim();
  const found =
    term === ''
      ? []
      : columns.flatMap(({ label, cards }) =>
          cards
            .filter(({ title }) => plain(title).includes(term))
            .map((card) => ({ ...card, column: label })),
        );
  const none = term !== '' && found.length === 0;
  return (
    <>
      <Input
        aria-label="Search card titles"
        placeholder="Search card titles"
        autoComplete="off"
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
        }}
        className="shrink-0"
      />
      {/* Always there, so that a screen reader hears the words arrive. */}
      <p role="status" className={none ? 'px-2 py-3 text-muted-foreground' : undefined}>
        {none && 'No matching cards'}
      </p>
      {found.length > 0 && (
        <ul className={cn('min-h-0 overflow-y-auto', below ? 'mt-1.5' : 'mb-1.5')}>
          {found.map((card) => {
            const link = linkOf(card.id);
            return (
              <li key={card.id}>
                <Link
                  href={link.href}
                  prefetch={false}
                  // Not called for a click with a modifier key, which opens a new tab.
                  onNavigate={(event) => {
                    event.preventDefault();
                    choose();
                    link.open();
                  }}
                  className="flex min-h-8 items-center gap-3 rounded-sm px-2 py-1.5 select-none hover:bg-foreground/5 focus-visible:-outline-offset-2 max-md:min-h-11"
                >
                  <span className="min-w-0 flex-1 text-title-sm wrap-anywhere">{card.title}</span>
                  <span className="max-w-2/5 text-right text-caption wrap-anywhere text-tertiary">
                    {card.column}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
