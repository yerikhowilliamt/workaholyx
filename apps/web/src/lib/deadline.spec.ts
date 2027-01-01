import { momentText, timeLeft, urgency } from './deadline';

const NOW = new Date('2027-03-10T03:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const after = (milliseconds: number) => new Date(NOW.getTime() + milliseconds).toISOString();

describe('a deadline', () => {
  it('tells the two 02:30 of a clock change apart', () => {
    const berlin = (instant: string) => momentText(instant, 'Europe/Berlin', NOW);
    expect(berlin('2027-10-31T00:30:00.000Z')).toBe('31 Oct, 02:30 CEST');
    expect(berlin('2027-10-31T01:30:00.000Z')).toBe('31 Oct, 02:30 CET');
  });

  it('names the year only when it is not this year there', () => {
    // Already 2028 in Jakarta, still 2027 in UTC.
    const newYear = new Date('2027-12-31T20:00:00.000Z');
    const instant = '2028-01-05T08:00:00.000Z';
    expect(momentText(instant, 'Asia/Jakarta', newYear)).toBe('5 Jan, 15:00 GMT+7');
    expect(momentText(instant, 'UTC', newYear)).toBe('5 Jan 2028, 08:00 UTC');
  });

  it('shows a zone the browser does not know in UTC', () => {
    expect(momentText('2027-03-16T08:00:00.000Z', 'Mars/Olympus', NOW)).toBe('16 Mar, 08:00 UTC');
  });

  it('is due soon from 24 hours and overdue at the instant', () => {
    const due = (milliseconds: number) =>
      urgency({ dueAt: after(milliseconds), status: 'IN_PROGRESS' }, NOW);
    expect(due(24 * HOUR + 1)).toBeNull();
    expect(due(24 * HOUR)).toBe('due-soon');
    expect(due(1)).toBe('due-soon');
    expect(due(0)).toBe('overdue');
    expect(due(-1)).toBe('overdue');
    expect(urgency({ dueAt: null, status: 'TO_DO' }, NOW)).toBeNull();
  });

  it('says neither on a finished card', () => {
    for (const status of ['DONE', 'CANCELLED'] as const) {
      for (const dueAt of [after(HOUR), after(-HOUR)]) {
        expect(urgency({ dueAt, status }, NOW)).toBeNull();
      }
    }
  });

  it('counts whole days, then names the moment', () => {
    const left = (milliseconds: number) => timeLeft(after(milliseconds), 'Asia/Jakarta', NOW);
    expect(left((6 * 24 + 20) * HOUR)).toBe('in 6d');
    expect(left(24 * HOUR)).toBe('in 1d');
    expect(left(24 * HOUR - 1)).toBe('at 11 Mar, 09:59 GMT+7');
    expect(left(1)).toBe('at 10 Mar, 10:00 GMT+7');
    expect(left(0)).toBeNull();
    expect(left(-1)).toBeNull();
  });
});
