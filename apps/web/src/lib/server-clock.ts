/**
 * The server's time, from the `Date` header of every answer: the clock of a device can be wrong,
 * and "overdue" must not be. The header holds whole seconds, so this is right to about a second.
 */
import { useEffect, useState } from 'react';

/** The server's clock minus the device's, in milliseconds. */
let offset = 0;

/** Takes the `Date` header of an answer that has just arrived; a missing or broken one is ignored. */
export function observeServerDate(header: string | null): void {
  const date = Date.parse(header ?? '');
  if (!Number.isNaN(date)) offset = date - Date.now();
}

/** Now, by the server's clock; by the device's until an answer has arrived. */
export function serverNow(): Date {
  return new Date(Date.now() + offset);
}

/** `serverNow()` for a page that stays open: it moves on every 30 seconds. */
export function useServerNow(): Date {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(serverNow());
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return now;
}
