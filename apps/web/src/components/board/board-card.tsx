import type { BoardCard as Card } from '@workaholyx/contracts';
import { Calendar, CalendarClock, CalendarX, CircleSlash, CornerUpLeft } from 'lucide-react';
import Link from 'next/link';
import { cn } from '../../lib/cn';
import { momentText, urgency } from '../../lib/deadline';
import { Avatar } from '../avatar';
import { Icon } from '../icon';
import { PriorityGlyph } from './priority-glyph';
import { StateIndicator } from './state-indicator';

const DEADLINES = {
  none: { icon: Calendar, color: 'text-tertiary' },
  'due-soon': { icon: CalendarClock, color: 'text-state-warning' },
  overdue: { icon: CalendarX, color: 'text-state-danger' },
} as const;

export function Deadline({
  card,
  dueAt,
  timeZone,
  now,
}: {
  card: Pick<Card, 'dueAt' | 'status'>;
  dueAt: string;
  timeZone: string;
  now: Date;
}) {
  const state = urgency(card, now);
  const { icon, color } = DEADLINES[state ?? 'none'];
  const text = momentText(dueAt, timeZone, now);
  // The zone stays quiet beside a warning (design.md §3.3).
  const zone = text.lastIndexOf(' ');
  return (
    <span className={cn('flex items-center gap-1', color)}>
      <Icon icon={icon} className="shrink-0" />
      <span>
        {/* Only the icon and the colour show it, so it is also said in words. */}
        {state === 'due-soon' && <span className="sr-only">Due soon: </span>}
        {text.slice(0, zone)} <span className="text-tertiary">{text.slice(zone + 1)}</span>
        {state === 'overdue' && ' · Overdue'}
      </span>
    </span>
  );
}

/** The avatar is decorative, so the role and the name stand beside it for a screen reader. */
function Person({ role, name }: { role: 'Assignee' | 'Reviewer'; name: string }) {
  return (
    <span className="flex">
      <span className="sr-only">
        {role}: {name}
      </span>
      <Avatar name={name} small />
    </span>
  );
}

/**
 * A card as its column shows it (design.md §6.2). `timeZone` is the workspace's and `now` the
 * moment that deadlines and countdowns are read against. With `link`, the whole card opens it.
 */
export function BoardCard({
  card,
  timeZone,
  now,
  link,
  selected = false,
  readOnly = false,
}: {
  card: Card;
  timeZone: string;
  now: Date;
  link?: { readonly href: string; readonly open: () => void };
  /** The card whose detail is open. */
  selected?: boolean;
  /** On an archived board a card does not lift under the pointer. */
  readOnly?: boolean;
}) {
  return (
    <article
      data-card-id={card.id}
      // `relative`: the hidden text is absolutely placed, and without this it escapes a column that
      // scrolls sideways, and the page scrolls with it.
      className={cn(
        'relative flex flex-col gap-4 rounded-card bg-card p-4.5 shadow-elevation-1 md:min-h-card-min',
        link !== undefined &&
          'motion-fast transition active:scale-98 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring',
        link !== undefined &&
          !readOnly &&
          'hover:-translate-y-0.5 hover:shadow-elevation-2 motion-reduce:hover:translate-none',
        selected && 'bg-card-selected shadow-selected hover:shadow-selected',
      )}
    >
      <h3 className="line-clamp-3 text-title-card wrap-anywhere">
        {link === undefined ? (
          card.title
        ) : (
          <Link
            href={link.href}
            // A board of two hundred cards must not ask for two hundred pages.
            prefetch={false}
            // The address changes without a request to the web server (the board stays when nothing
            // answers there). A click with a modifier key still opens a new tab.
            onNavigate={(event) => {
              event.preventDefault();
              link.open();
            }}
            aria-current={selected ? 'true' : undefined}
            className={cn(
              'after:absolute after:inset-0 after:rounded-card focus-visible:outline-none',
              readOnly && 'after:cursor-default',
            )}
          >
            {card.title}
          </Link>
        )}
      </h3>
      <StateIndicator card={card} timeZone={timeZone} now={now} />
      <div className="mt-auto flex flex-wrap items-center gap-x-2.5 gap-y-2 text-caption tabular-nums">
        {/* Over the title's link, or the word would not show. The keyboard has that link. */}
        <span
          className={cn('relative flex', link && (readOnly ? 'cursor-default' : 'cursor-pointer'))}
          onClick={link?.open}
        >
          <PriorityGlyph priority={card.priority} />
        </span>
        {card.dueAt !== null && (
          <Deadline card={card} dueAt={card.dueAt} timeZone={timeZone} now={now} />
        )}
        {card.revisionRequested && (
          <span className="flex items-center gap-1 text-muted-foreground">
            <Icon icon={CornerUpLeft} className="shrink-0" />
            Revision requested
          </span>
        )}
        {card.status === 'CANCELLED' && (
          <span className="flex items-center gap-1 text-tertiary">
            <Icon icon={CircleSlash} className="shrink-0" />
            Cancelled
          </span>
        )}
        {/* Side by side: overlapped, the second would hide the initials of the first. */}
        <span className="ml-auto flex gap-1">
          <Person role="Assignee" name={card.assignee.name} />
          {card.reviewer !== null && <Person role="Reviewer" name={card.reviewer.name} />}
        </span>
      </div>
    </article>
  );
}
