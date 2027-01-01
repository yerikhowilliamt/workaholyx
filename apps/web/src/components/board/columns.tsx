'use client';

import type { BoardColumn } from '@workaholyx/contracts';
import {
  CircleCheck,
  CircleDashed,
  CircleDot,
  CirclePause,
  CircleSlash,
  type LucideIcon,
  ScanEye,
} from 'lucide-react';
import { useState } from 'react';
import { cn } from '../../lib/cn';
import { Icon } from '../icon';
import { BoardCard } from './board-card';
import { ColumnSwitcher } from './column-switcher';

type Status = BoardColumn['status'];

// By the status, not by the name a workspace gave it (design.md §5.3).
const ICONS: Record<Status, LucideIcon> = {
  TO_DO: CircleDashed,
  IN_PROGRESS: CircleDot,
  AWAITING_REVIEW: CirclePause,
  IN_REVIEW: ScanEye,
  DONE: CircleCheck,
  CANCELLED: CircleSlash,
};

/**
 * The columns of a board (design.md §4.4): one at a time on a phone, side by side with a sideways
 * scroll from 768px, and all of them in sight from 1280px. Every column is in the page at every
 * width and the style sheet hides the others, so nothing jumps when the page opens.
 */
export function Columns({
  columns,
  timeZone,
  now,
}: {
  columns: readonly BoardColumn[];
  timeZone: string;
  now: Date;
}) {
  const [chosen, setChosen] = useState<Status>();
  // A change of the review policy can take the chosen column away.
  const current = (columns.find(({ status }) => status === chosen) ?? columns[0])?.status;
  return (
    <>
      <ColumnSwitcher columns={columns} current={current} onChoose={setChosen} />
      <div
        role="region"
        aria-label="Columns"
        // The cards hold nothing that takes the focus, and the arrow keys have to scroll.
        tabIndex={0}
        className="-mx-gutter flex snap-x snap-mandatory scroll-px-gutter gap-5 overflow-x-auto px-gutter py-1"
      >
        {columns.map((column) => (
          <Column
            key={column.status}
            column={column}
            isCurrent={column.status === current}
            timeZone={timeZone}
            now={now}
          />
        ))}
      </div>
    </>
  );
}

function Column({
  column: { status, label, cards },
  isCurrent,
  timeZone,
  now,
}: {
  column: BoardColumn;
  /** The one a phone shows. */
  isCurrent: boolean;
  timeZone: string;
  now: Date;
}) {
  const heading = `column-${status}`;
  return (
    <section
      aria-labelledby={heading}
      className={cn(
        'flex min-w-0 flex-1 snap-start flex-col gap-3.5 md:max-xl:w-column md:max-xl:flex-none xl:min-w-column-min',
        !isCurrent && 'max-md:hidden',
      )}
    >
      {/* On a phone the switcher shows the same, so this is for screen readers only. */}
      <div className="flex items-center gap-2 max-md:sr-only">
        <Icon icon={ICONS[status]} className="shrink-0 text-muted-foreground" />
        <h2 id={heading} className="min-w-0 text-title-sm wrap-anywhere">
          {label}
        </h2>
        <span className="ml-auto text-label text-tertiary tabular-nums">{cards.length}</span>
      </div>
      {cards.length === 0 ? (
        <p className="rounded-card px-3 py-7 text-center text-tertiary shadow-elevation-0">
          No cards
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {cards.map((card) => (
            <li key={card.id}>
              <BoardCard card={card} timeZone={timeZone} now={now} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
