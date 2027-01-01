/**
 * A card's deadline and the countdowns of its chips (FR-38; design.md §5.1). An instant is one
 * point in time: the zone of the workspace is used only to write it. The caller gives "now", so
 * that every card of a page reads the same moment and a test can stand on a boundary.
 */
import type { BoardCard } from '@workaholyx/contracts';

const DAY = 24 * 60 * 60 * 1000;

/** A browser with older zone data throws for a zone it does not know: UTC then, with its label. */
function known(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/**
 * For example "1 Oct, 15:00 GMT+7", in the zone given and with the browser's short name for it,
 * which is the last word and holds no space. The year shows only when it is not this year there.
 */
export function momentText(instant: string, timeZone: string, now: Date): string {
  const zone = known(timeZone);
  const year = new Intl.DateTimeFormat('en-GB', { year: 'numeric', timeZone: zone });
  const moment = new Date(instant);
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(year.format(moment) !== year.format(now) && { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: zone,
    timeZoneName: 'short',
  }).format(moment);
}

/**
 * What is left until an instant: "in 6d" in whole days, rounded down so that it never promises
 * more time than there is, "at …" below 24 hours, and null from the instant on.
 */
export function timeLeft(instant: string, timeZone: string, now: Date): string | null {
  const left = Date.parse(instant) - now.getTime();
  if (left <= 0) return null;
  return left < DAY
    ? `at ${momentText(instant, timeZone, now)}`
    : `in ${String(Math.floor(left / DAY))}d`;
}

/** Overdue from the instant, due soon from 24 hours before; never for a finished card. */
export function urgency(
  { dueAt, status }: Pick<BoardCard, 'dueAt' | 'status'>,
  now: Date,
): 'overdue' | 'due-soon' | null {
  if (dueAt === null || status === 'DONE' || status === 'CANCELLED') return null;
  const left = Date.parse(dueAt) - now.getTime();
  if (left <= 0) return 'overdue';
  return left <= DAY ? 'due-soon' : null;
}
