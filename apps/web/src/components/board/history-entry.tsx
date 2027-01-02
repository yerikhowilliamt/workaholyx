// One change of a card's history: who did what and when, and the words that came with it. It reads
// nothing, and everything a person typed is shown as text.
'use client';

import type { CardHistoryItem, CardPriority, StatusLabels } from '@workaholyx/contracts';
import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import { momentText } from '../../lib/deadline';
import { Button } from '../ui/button';

/** A change as this page reads it: a kind it does not know is null. */
export type Change = Omit<CardHistoryItem, 'changeType'> & {
  changeType: CardHistoryItem['changeType'] | null;
};

export const PRIORITIES: Record<CardPriority, string> = {
  HIGH: 'High',
  NORMAL: 'Normal',
  LOW: 'Low',
};

/** What the person did. The kinds that name a thing get it added. */
const DID: Record<NonNullable<Change['changeType']>, string> = {
  CREATED: 'created the card',
  STARTED: 'started the work',
  SUBMITTED: 'submitted for review',
  COMPLETED: 'completed the work',
  REVIEW_STARTED: 'began the review',
  REVISION_REQUESTED: 'requested a revision',
  APPROVED: 'approved the work',
  CANCELLED: 'cancelled the card',
  METADATA_EDITED: 'changed',
  ASSIGNMENT_REPLACED: 'replaced',
  ATTACHMENT_ADDED: 'added the file',
  ATTACHMENT_REMOVED: 'removed the file',
  COMMENT_EDITED: 'edited a comment',
  COMMENT_DELETED: 'deleted a comment',
  DELETION_REQUESTED: 'asked to delete the card',
  RESOLUTION_APPLIED: 'decided the dispute',
};

const FIELDS = {
  TITLE: 'the title',
  DESCRIPTION: 'the description',
  DUE_AT: 'the due date',
  PRIORITY: 'the priority',
} as const;

/** Why somebody no longer held a role, after their name. */
const WHY = {
  INITIAL: '',
  MEMBER_LEFT: 'left the workspace.',
  MEMBER_REMOVED: 'was removed from the workspace.',
  MEMBER_DEACTIVATED: 'was deactivated.',
  REVIEWER_ELIGIBILITY_REVOKED: 'may no longer review.',
} as const;

interface Shown {
  readonly labels: StatusLabels;
  readonly timeZone: string;
  readonly now: Date;
}

/** The short name of the zone now, as it is written after a time. */
export function zoneName(timeZone: string, now: Date): string {
  return momentText(now.toISOString(), timeZone, now).replace(/^.* /, '');
}

export function HistoryEntry({ change, labels, timeZone, now }: Shown & { change: Change }) {
  const { fromStatus, toStatus, disputeClosesAt } = change;
  // The zone named above the list is left out. Another one, as with summer time, stays.
  const above = ` ${zoneName(timeZone, now)}`;
  const when = (instant: string) => {
    const text = momentText(instant, timeZone, now);
    return text.endsWith(above) ? text.slice(0, -above.length) : text;
  };
  const [first, ...more] = sentences(change);
  return (
    <li className="flex flex-col gap-1">
      <p className="wrap-anywhere">
        <span className="font-semibold">{change.actor.name}</span> {first}
      </p>
      {more.map((sentence) => (
        <p key={sentence} className="wrap-anywhere">
          {sentence}
        </p>
      ))}
      <p className="text-label text-muted-foreground tabular-nums">
        {when(change.persistedAt)}
        {fromStatus !== null && toStatus !== null && fromStatus !== toStatus && (
          <span className="wrap-anywhere">{` · ${labels[fromStatus]} → ${labels[toStatus]}`}</span>
        )}
      </p>
      {[change.workSummary, change.reason].map(
        (words, index) =>
          words !== null && (
            <p key={index} className="whitespace-pre-wrap wrap-anywhere">
              {words}
            </p>
          ),
      )}
      {change.fields.map(({ field, before, after }) => {
        if (field === 'DESCRIPTION') {
          return <BeforeAfter key={field} before={before ?? 'none'} after={after ?? 'none'} />;
        }
        const text = (value: string | null) => {
          if (value === null) return 'none';
          if (field === 'DUE_AT') return momentText(value, timeZone, now);
          return field === 'PRIORITY' ? PRIORITIES[value as CardPriority] : value;
        };
        return (
          <p key={field} className="wrap-anywhere tabular-nums">
            {`${text(before)} → ${text(after)}`}
          </p>
        );
      })}
      {change.finality === 'OPEN' &&
        disputeClosesAt !== null &&
        Date.parse(disputeClosesAt) > now.getTime() && (
          <p className="text-label text-muted-foreground tabular-nums">
            Final on {when(disputeClosesAt)}
          </p>
        )}
    </li>
  );
}

/** The first follows the name of the person; a change of two roles has a second. */
function sentences({ changeType, fields, assignments, attachment }: Change): string[] {
  if (changeType === null) return ['changed the card'];
  const did = DID[changeType];
  if (changeType === 'METADATA_EDITED') {
    const names = fields.map(({ field }) => FIELDS[field]);
    return [`${did} ${new Intl.ListFormat('en-GB').format(names)}`];
  }
  if (changeType === 'ASSIGNMENT_REPLACED') {
    return assignments.map(({ role, previous, next, reason }) => {
      const left = previous?.name ?? 'none';
      return `${did} the ${role.toLowerCase()}: ${left} → ${next.name}. ${left} ${WHY[reason]}`;
    });
  }
  return [attachment === null ? did : `${did} ${attachment.filename}`];
}

/** A long text before and after its change: three lines of each until the person asks for all. */
function BeforeAfter({ before, after }: { before: string; after: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    // Also when the width changes, and with it the number of lines.
    const observer = new ResizeObserver(() => {
      setCut(
        [...element.querySelectorAll('[data-text]')].some(
          (text) => text.scrollHeight > text.clientHeight,
        ),
      );
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);
  return (
    <div ref={box} tabIndex={-1} className="flex flex-col gap-1 outline-none">
      {[
        ['Before', before],
        ['After', after],
      ].map(([name, text]) => (
        <Fragment key={name}>
          <p className="text-label text-muted-foreground">{name}</p>
          <p
            data-text
            className={cn('whitespace-pre-wrap wrap-anywhere', !whole && 'line-clamp-3')}
          >
            {text}
          </p>
        </Fragment>
      ))}
      {!whole && cut && (
        <Button
          variant="secondary"
          size="sm"
          className="self-start"
          onClick={() => {
            // The button leaves with the focus.
            box.current?.focus();
            setWhole(true);
          }}
        >
          Show all
        </Button>
      )}
    </div>
  );
}
