// The panel of one thing beside a page (design.md 4.4, 6.5): beside it from 1280px, where the page
// stays usable; over it and modal below; a bottom sheet with a handle on phones.
'use client';

import { X } from 'lucide-react';
import { Dialog as Primitive } from 'radix-ui';
import { type ReactNode, useSyncExternalStore } from 'react';
import { Icon } from '../icon';
import { Button } from './button';
import { DragHandle } from './dialog';
import { Tooltip } from './tooltip';

/** Names the panel to screen readers; the content renders one. */
export const SheetTitle = Primitive.Title;

/** The width of Tailwind's `xl`, from which the page beside the panel stays usable. */
const BESIDE = '(min-width: 80rem)';

function onWidthChange(changed: () => void) {
  const query = window.matchMedia(BESIDE);
  query.addEventListener('change', changed);
  return () => {
    query.removeEventListener('change', changed);
  };
}

/**
 * The content puts the focus where it wants it when it is mounted. That also covers a change of
 * width across 1280px, where Radix mounts the content again. `closed` runs after the panel has
 * left the page, to give the focus back.
 */
export function Sheet({
  open,
  close,
  closed,
  closeLabel,
  children,
}: {
  open: boolean;
  /** Asked for by Close, Escape, the scrim and the handle. */
  close: () => void;
  closed: () => void;
  closeLabel: string;
  children: ReactNode;
}) {
  const beside = useSyncExternalStore(
    onWidthChange,
    () => window.matchMedia(BESIDE).matches,
    () => false,
  );
  return (
    <Primitive.Root
      open={open}
      modal={!beside}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Primitive.Portal>
        <Primitive.Overlay className="fixed inset-0 z-50 bg-overlay-scrim backdrop-blur-scrim motion-slow data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
        <Primitive.Content
          aria-describedby={undefined}
          className="fixed z-50 flex flex-col bg-popover text-popover-foreground motion-slow max-md:inset-x-0 max-md:bottom-0 max-md:h-sheet max-md:rounded-t-sheet max-md:shadow-elevation-3 max-md:data-[state=closed]:slide-out-to-bottom max-md:data-[state=open]:slide-in-from-bottom data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 md:top-panel-top md:right-4 md:bottom-4 md:w-panel md:rounded-lg md:pt-2.5 md:shadow-elevation-sheet md:data-[state=closed]:slide-out-to-right-8 md:data-[state=open]:slide-in-from-right-8"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // Also called when the content is mounted again for another width.
            if (!open) closed();
          }}
          onInteractOutside={(event) => {
            // Beside the page, what is done there leaves the panel open.
            if (beside) event.preventDefault();
          }}
        >
          <DragHandle close={close} />
          {/* Beside the page the keyboard leaves the panel (design.md 4.4). Radix keeps Tab inside
              it at every width, so the key stops here before it gets there (design.md 8.3). */}
          <div
            className="contents"
            onKeyDown={(event) => {
              if (beside && event.key === 'Tab') event.stopPropagation();
            }}
          >
            {children}
            {/* Last, so that the keyboard reaches the content first. */}
            <Tooltip label={closeLabel}>
              <Primitive.Close asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={closeLabel}
                  className="absolute top-2.5 right-3 max-md:top-11"
                >
                  <Icon icon={X} />
                </Button>
              </Primitive.Close>
            </Tooltip>
          </div>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
