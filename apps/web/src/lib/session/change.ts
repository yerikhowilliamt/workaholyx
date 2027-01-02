import { useQueryClient } from '@tanstack/react-query';
import type { CurrentUser } from '@workaholyx/contracts';
import { explain } from '../api/errors';
import { currentGeneration } from './generation';
import { isSamePerson } from './session';

const NOT_SENT =
  'Nothing was sent, because we could not check who is signed in. Check your connection and try again.';

/**
 * Calls `send` only while the session cookie belongs to the person on the page: another tab can
 * have signed in somebody else, and the change would be made in their name.
 *
 * For somebody else nothing is sent, the page changes to that person, and this throws the abort
 * reason, as a request of an ended generation does. When `/me` cannot be read nothing is sent
 * either, and the failure says so.
 */
export async function guarded<T>(userId: string, send: () => Promise<T>): Promise<T> {
  const { signal } = currentGeneration();
  await isSamePerson(userId).catch(explain({}, NOT_SENT));
  signal.throwIfAborted();
  return send();
}

/**
 * The way to every change a page sends; a lint rule refuses one outside `change(…)`:
 *
 *   const change = useChange(user);
 *   await change(() => request('POST', '/organizations', { body, schema }).catch(explain(…)));
 *
 * `explain` belongs inside, so that its text for an unknown result never shows for a change that
 * was not sent. After the change, also a refused one, every list and page on the screen is read
 * again. This does not wait for it.
 */
export function useChange(user: CurrentUser) {
  const cache = useQueryClient();
  return <T>(send: () => Promise<T>): Promise<T> =>
    guarded(user.id, () =>
      send().finally(() => {
        // invalidateQueries() does not cancel a read that has brought no data yet, so what it read
        // before the change would stand. Both calls stay synchronous: <Leave> cancels the reads
        // that follow a change as soon as the change has ended.
        void cache.cancelQueries({ predicate: ({ state }) => state.data === undefined });
        void cache.invalidateQueries();
      }),
    );
}
