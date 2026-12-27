import { useInfiniteQuery } from '@tanstack/react-query';
import { requestPage } from '../api/client';
import type { Schema } from '../api/parse';

/**
 * A list the API gives in pages, for `<List>`:
 *
 *   const list = useList(cacheKey({ user }, 'organizations'), '/organizations', organizationSchema);
 *
 * It starts with the first page; `more` reads the next one. When the list is read again (the tab
 * becomes visible, the network returns, a change was made), every page that was open is read
 * again from the start.
 */
export function useList<T extends Schema>(
  key: readonly string[],
  path: `/${string}`,
  schema: T,
): PagedList<T['_output']> {
  const query = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam, signal }) =>
      requestPage(pageParam === null ? path : `${path}?cursor=${encodeURIComponent(pageParam)}`, {
        schema,
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: ({ meta }) => meta.nextCursor,
  });
  // Read here, not in `more`: the query tells this component only of what it reads while rendering.
  const { isFetching, isRefetchError } = query;
  return {
    items: query.data?.pages.flatMap(({ data }) => data),
    error: query.error,
    hasMore: query.hasNextPage,
    more: async () => {
      // The next page alone would cancel a read of the whole list, or hide that it failed, and
      // leave its old rows as if they were new.
      if (isFetching || isRefetchError) {
        const { isError } = await query.refetch({ cancelRefetch: false });
        if (isError) return;
      }
      await query.fetchNextPage();
    },
    again: () => query.refetch(),
  };
}

export interface PagedList<Item> {
  /** Every row read so far; undefined before the first answer. */
  readonly items: readonly Item[] | undefined;
  /** Why the last read failed; the rows read before stay. */
  readonly error: Error | null;
  readonly hasMore: boolean;
  /** Reads the next page; ends when it is there, or when `error` says why it is not. */
  readonly more: () => Promise<void>;
  readonly again: () => Promise<unknown>;
}
