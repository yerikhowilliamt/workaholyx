'use client';

import { useEffect, useRef, useState } from 'react';
import { errorText } from '../lib/api/errors';
import { useAction } from '../lib/forms/use-form';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Dialog, DialogClose, DialogContent, DialogFooter } from './ui/dialog';

/**
 * Asks before an action that takes away a person's access (design.md 6.11). It is open from its
 * first render; `closed` is the moment to stop rendering it:
 *
 *   {opener && <ConfirmDialog opener={opener} … closed={() => setOpener(null)} />}
 *
 * Render it beside a list, never inside a row: the row can go away while the dialog is open. While
 * `run` is under way it cannot be closed, so that a refusal is always read.
 */
export function ConfirmDialog({
  title,
  description,
  action,
  opener,
  run,
  closed,
}: {
  /** The question, with whom it is about. */
  title: string;
  /** What follows. */
  description: string;
  /** Names the action on its button. */
  action: string;
  /** The button that asked. */
  opener: HTMLElement;
  /** Its failure shows in the dialog, which stays open. */
  run: () => Promise<void>;
  closed: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [row] = useState(() => opener.closest('li'));
  const [beside] = useState(() => row?.nextElementSibling ?? row?.previousElementSibling);
  const [name] = useState(() => nameOf(opener));
  const isDone = useRef(false);
  const problem = useRef<HTMLDivElement>(null);
  const {
    pending,
    failure,
    run: confirm,
  } = useAction(async () => {
    // The button stays for as long as the closing dialog fades, and still takes a click or Enter.
    if (!open) return;
    await run();
    isDone.current = true;
    setOpen(false);
  });
  useEffect(() => {
    if (failure !== undefined) problem.current?.focus();
  }, [failure]);

  const giveFocusBack = () => {
    // Not to the button when the action is done, or when the button says something else now, for
    // example because somebody else was faster: another Enter would press it.
    const isSame = !isDone.current && nameOf(opener) === name;
    const places = [isSame ? opener : null, row, beside, document.querySelector('h1')];
    const place = places.find((each) => each?.isConnected);
    if (place instanceof HTMLElement) place.focus();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={() => {
        if (!pending) setOpen(false);
      }}
    >
      <DialogContent
        title={title}
        description={description}
        locked={pending}
        // Radix gives the focus back to a `DialogTrigger` only, and there is none.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          giveFocusBack();
          closed();
        }}
      >
        {failure !== undefined && (
          <div ref={problem} tabIndex={-1} className="outline-none">
            <Alert tone="danger">{errorText(failure)}</Alert>
          </div>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" disabled={pending}>
              Cancel
            </Button>
          </DialogClose>
          <Button variant="destructive" loading={pending} onClick={() => void confirm()}>
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What a button is called; `<MemberRow>` names a person in the `aria-label`. */
function nameOf(button: HTMLElement): string | null {
  return button.getAttribute('aria-label') ?? button.textContent;
}
