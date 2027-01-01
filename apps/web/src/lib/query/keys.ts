// The cache of one generation: how its entries are named and when a request is repeated.
import { QueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/errors';
import type { SignedIn } from '../session/session';
import { newerSnapshot } from './board-snapshot';

/**
 * The key of a cache entry: the user, the scope the data belongs to (for example `account`), then
 * what it is. It takes the user, so there is no key without a signed-in one.
 */
export function cacheKey(
  { user }: Pick<SignedIn, 'user'> & Partial<SignedIn>,
  scope: string,
  ...parts: readonly string[]
): readonly string[] {
  return [user.id, scope, ...parts];
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      // `always`: by default a request made while the browser is offline waits and is sent when it
      // is back. For a change that would be a repeat nobody asked for, and a read would hang
      // instead of showing its error.
      queries: {
        networkMode: 'always',
        // By default only old data is read again, and its age is told by the clock of the device:
        // one set back would stop these reads for as long as it went back. `networkMode: 'always'`
        // also turns the default of the second off. A read under way is not sent twice.
        refetchOnWindowFocus: 'always',
        refetchOnReconnect: 'always',
        retry: (failures, error) => failures < 2 && isPassing(error),
        // Here and not at one read: a query takes its options from whoever set them last, so a
        // second reader of the same key would switch the rule off.
        structuralSharing: newerSnapshot,
      },
      mutations: { networkMode: 'always', retry: false },
    },
  });
}

/** No answer, or a failure of the server: the same read may work a moment later. */
function isPassing(error: unknown): boolean {
  return error instanceof ApiError && (error.status === null || error.status >= 500);
}
