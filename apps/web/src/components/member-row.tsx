'use client';

import { UserX } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { useAction } from '../lib/forms/use-form';
import { Row } from './list';
import { Chip } from './ui/alert';
import { Button } from './ui/button';

export interface MemberAction {
  readonly label: string;
  /** Deals with its own failure. `opener` is the button, for a dialog that gives the focus back. */
  readonly run: (opener: HTMLElement) => Promise<void> | void;
}

/** One member of an organization or a workspace, with the actions the person on the page has. */
export function MemberRow({
  name,
  email,
  facts,
  joinedAt,
  isDeactivated,
  isDeactivatedInOrganization = false,
  actions,
}: {
  name: string;
  email?: string;
  /** What else to know, in a few words each, for example the role. */
  facts: readonly string[];
  joinedAt: string;
  isDeactivated: boolean;
  /** A workspace member whom the organization has deactivated. */
  isDeactivatedInOrganization?: boolean;
  actions: readonly MemberAction[];
}) {
  // One command of the row at a time, also after its button was replaced: an answer still under way
  // could otherwise undo what the new button did.
  const command = useAction(async (run: MemberAction['run'], opener: HTMLElement) => {
    await run(opener);
  });
  return (
    <Row name={name} wholeName>
      <div className="min-w-0 text-label text-muted-foreground">
        {email !== undefined && <p className="wrap-anywhere">{email}</p>}
        <p>
          {facts.map((fact) => `${fact} · `)}
          Joined <time dateTime={joinedAt}>{MOMENT.format(new Date(joinedAt))}</time>
        </p>
      </div>
      {isDeactivated && (
        <Chip tone="warning" icon={UserX}>
          Deactivated
        </Chip>
      )}
      {isDeactivatedInOrganization && (
        <Chip tone="warning" icon={UserX}>
          Deactivated in the organization
        </Chip>
      )}
      {actions.length > 0 && (
        <div className="flex flex-wrap gap-2 max-md:mt-2 md:ml-auto md:justify-end">
          {/* By label: a button that comes to say something else is a new one. */}
          {actions.map(({ label, run }) => (
            <ActionButton
              key={label}
              name={name}
              label={label}
              busy={command.pending}
              run={(opener) => command.run(run, opener)}
            />
          ))}
        </div>
      )}
    </Row>
  );
}

// In the time zone of the browser, and in the language of the page.
export const MOMENT = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

/**
 * A small button of a row. `name` tells it apart from those of the other rows. When it leaves the
 * page with the focus, its row takes it, so that another Enter presses nothing.
 */
export function ActionButton({
  name,
  label,
  run,
  busy = false,
}: MemberAction & { name: string; busy?: boolean }) {
  const { pending, run: start } = useAction(async (opener: HTMLElement) => {
    await run(opener);
  });
  const button = useRef<HTMLButtonElement>(null);
  // A layout effect ends while the button is still on the page, with the focus it had.
  useLayoutEffect(() => {
    const own = button.current;
    return () => {
      // Not by scrolling: the person can be reading elsewhere on the page.
      if (document.activeElement === own) own?.closest('li')?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <Button
      ref={button}
      size="sm"
      variant="secondary"
      aria-label={`${label} ${name}`}
      loading={pending || busy}
      onClick={({ currentTarget, detail }) => {
        // The second click of a double click can land on a row that has moved up.
        if (detail <= 1) void start(currentTarget);
      }}
    >
      {label}
    </Button>
  );
}
