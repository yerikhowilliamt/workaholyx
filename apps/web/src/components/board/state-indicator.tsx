import type { BoardCard } from '@workaholyx/contracts';
import { CirclePause, Clock, GitCompare, Scale, Trash2 } from 'lucide-react';
import type { ComponentProps } from 'react';
import { timeLeft } from '../../lib/deadline';
import { Chip } from '../ui/alert';

type State = Pick<ComponentProps<typeof Chip>, 'tone' | 'icon'> & { text: string };

/** Every state of the card that has a chip, the most important first (design.md §5.1). */
function states(card: BoardCard, timeZone: string, now: Date): State[] {
  const { openCase, heldRoles, deletion, outcome } = card;
  const list: State[] = [];
  if (openCase !== null) {
    list.push(
      openCase.origin === 'MANUAL'
        ? { tone: 'case', icon: Scale, text: 'Under review by owner' }
        : { tone: 'case', icon: GitCompare, text: 'Conflict — awaiting owner' },
    );
  }
  if (heldRoles.length > 0) {
    const who = (['ASSIGNEE', 'REVIEWER'] as const)
      .filter((role) => heldRoles.includes(role))
      .join(' and ')
      .toLowerCase();
    list.push({ tone: 'warning', icon: CirclePause, text: `On hold — ${who} unavailable` });
  }
  if (deletion !== null) {
    // Once authorized the cleanup cannot be stopped, so there is nothing left to count.
    const pending = deletion.state === 'PENDING';
    const left = pending ? timeLeft(deletion.earliestDeletionAt, timeZone, now) : null;
    let text = left === null ? 'Being deleted' : `Deleting ${left}`;
    // An open case holds a pending deletion past its time (FR-33).
    if (pending && left === null && openCase !== null) text = 'Deletion on hold';
    list.push({ tone: 'danger', icon: Trash2, text });
  }
  // Only an open change becomes final by itself: a disputed or settled one must not say it will.
  if (outcome?.finality === 'OPEN' && outcome.finalAt !== null) {
    const left = timeLeft(outcome.finalAt, timeZone, now);
    if (left !== null) list.push({ tone: 'info', icon: Clock, text: `Final ${left}` });
  }
  return list;
}

/** The state chips of a card preview: at most two (design.md §5.1). */
export function StateIndicator({
  card,
  timeZone,
  now,
}: {
  card: BoardCard;
  timeZone: string;
  now: Date;
}) {
  const shown = states(card, timeZone, now).slice(0, 2);
  if (shown.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5 tabular-nums">
      {shown.map(({ text, ...chip }) => (
        <li key={text} className="flex">
          <Chip {...chip}>{text}</Chip>
        </li>
      ))}
    </ul>
  );
}
