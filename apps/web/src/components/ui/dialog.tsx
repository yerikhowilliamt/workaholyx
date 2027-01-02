'use client';

import { X } from 'lucide-react';
import { Dialog as Primitive } from 'radix-ui';
import { type ComponentProps, type PointerEvent, type ReactNode, useRef } from 'react';
import { cn } from '../../lib/cn';
import { Icon } from '../icon';
import { Button } from './button';
import { Tooltip } from './tooltip';

export const Dialog = Primitive.Root;
export const DialogTrigger = Primitive.Trigger;
export const DialogClose = Primitive.Close;

/** A drag shorter than this puts the sheet back. */
const DRAG_TO_CLOSE_PX = 120;

/**
 * The handle of the phone's bottom sheet. Only it starts a drag, so the content scrolls as usual.
 * Keyboard and screen reader users close with Escape or the close button, so it is hidden from
 * them.
 */
export function DragHandle({ close }: { close: () => void }) {
  const start = useRef<number | null>(null);
  const move = (event: PointerEvent<HTMLDivElement>, end: boolean) => {
    const sheet = event.currentTarget.parentElement;
    if (start.current === null || sheet === null) return;
    const distance = Math.max(0, event.clientY - start.current);
    // No transition while the finger moves the sheet, or it lags behind it.
    sheet.style.transitionProperty = end ? '' : 'none';
    sheet.style.translate = end ? '' : `0 ${String(distance)}px`;
    if (!end) return;
    start.current = null;
    if (distance >= DRAG_TO_CLOSE_PX && event.type === 'pointerup') close();
  };
  return (
    <div
      data-drag-handle=""
      aria-hidden="true"
      className="flex h-11 shrink-0 cursor-grab touch-none items-center justify-center md:hidden"
      onPointerDown={(event) => {
        start.current = event.clientY;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        move(event, false);
      }}
      onPointerUp={(event) => {
        move(event, true);
      }}
      onPointerCancel={(event) => {
        move(event, true);
      }}
    >
      <span className="h-1 w-10 rounded-full bg-border-strong" />
    </div>
  );
}

/**
 * Without a control the content cannot take the focus, and the keyboard then scrolls nothing: the
 * focus stays on Close, outside of it.
 */
export function focusableWithoutControl(content: HTMLDivElement | null) {
  if (content?.querySelector('a[href], button, input, select, textarea') === null) {
    content.tabIndex = 0;
  }
}

/**
 * A centred dialog from 768px and a bottom sheet below it (design.md 6.5). `title` names it to
 * screen readers; `description` is optional. While `locked`, Close is disabled; whoever holds `open`
 * also has to ignore `onOpenChange`, which Escape and the scrim still call.
 */
export function DialogContent({
  title,
  description,
  locked,
  children,
  className,
  ...props
}: Omit<ComponentProps<typeof Primitive.Content>, 'title'> & {
  title: ReactNode;
  description?: ReactNode;
  locked?: boolean;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  return (
    <Primitive.Portal>
      <Primitive.Overlay className="fixed inset-0 z-50 bg-overlay-scrim backdrop-blur-scrim motion-slow data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
      <Primitive.Content
        className={cn(
          'fixed z-50 flex flex-col bg-popover text-popover-foreground shadow-elevation-3 motion-slow data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
          'max-md:inset-x-0 max-md:bottom-0 max-md:h-sheet max-md:rounded-t-sheet max-md:data-[state=open]:slide-in-from-bottom max-md:data-[state=closed]:slide-out-to-bottom',
          'md:top-1/2 md:left-1/2 md:max-h-sheet md:w-dialog md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-lg md:data-[state=open]:zoom-in-95',
          className,
        )}
        {...(description === undefined ? { 'aria-describedby': undefined } : {})}
        {...props}
      >
        <DragHandle close={() => closeButton.current?.click()} />
        {/* Beside the close button, which sits in the corner. In a very low window, or a narrow and
            low one, a long title would leave no room for what follows, so it is cut; screen readers
            still read all of it. The space below is a margin: in a padding a third line shows. */}
        <Primitive.Title className="mb-3 shrink-0 pt-6 pr-16 pl-6 text-title-lg wrap-anywhere max-md:pt-4 [@media(height<320px)]:line-clamp-2 [@media(width<480px)_and_(height<440px)]:line-clamp-2">
          {title}
        </Primitive.Title>
        {/* Only this scrolls, so nothing passes under the close button. */}
        <div
          ref={focusableWithoutControl}
          className="flex flex-col gap-4 overflow-y-auto px-6 pt-1 pb-6"
        >
          {description === undefined ? null : (
            <Primitive.Description className="text-body wrap-anywhere text-muted-foreground">
              {description}
            </Primitive.Description>
          )}
          {children}
        </div>
        {/* Last, so that opening the dialog focuses its first control and not this one. */}
        <Tooltip label="Close">
          <Primitive.Close asChild>
            <Button
              ref={closeButton}
              variant="ghost"
              size="icon"
              aria-label="Close"
              disabled={locked}
              className="absolute top-5 right-3 max-md:top-12"
            >
              <Icon icon={X} />
            </Button>
          </Primitive.Close>
        </Tooltip>
      </Primitive.Content>
    </Primitive.Portal>
  );
}

export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('flex flex-col-reverse gap-2 md:flex-row md:justify-end', className)}
      {...props}
    />
  );
}
