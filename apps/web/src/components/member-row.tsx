'use client';

import { UserX } from 'lucide-react';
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
  actions,
}: {
  name: string;
  email?: string;
  /** What else to know, in a few words each, for example the role. */
  facts: readonly string[];
  joinedAt: string;
  isDeactivated: boolean;
  /** An action that takes the place of another one keeps its position, and with it the focus. */
  actions: readonly MemberAction[];
}) {
  return (
    <Row name={name}>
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
      {actions.length > 0 && (
        <div className="flex shrink-0 gap-2 max-md:mt-2 md:ml-auto">
          {actions.map((action, position) => (
            <ActionButton key={position} name={name} {...action} />
          ))}
        </div>
      )}
    </Row>
  );
}

// In the time zone of the browser, and in the language of the page.
const MOMENT = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

function ActionButton({ name, label, run }: MemberAction & { name: string }) {
  const { pending, run: start } = useAction(async (opener: HTMLElement) => {
    await run(opener);
  });
  return (
    <Button
      size="sm"
      variant="secondary"
      aria-label={`${label} ${name}`}
      loading={pending}
      onClick={({ currentTarget }) => void start(currentTarget)}
    >
      {label}
    </Button>
  );
}
