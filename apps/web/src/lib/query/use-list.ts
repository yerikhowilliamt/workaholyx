import {
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { requestPage } from '../api/client';
import { ApiError } from '../api/errors';
import type { Schema } from '../api/parse';

type Page<T extends Schema> = Awaited<ReturnType<typeof requestPage<T>>>;

/**
 * A list the API gives in pages, for `<List>`:
 *
 *   const list = useList(cacheKey({ user }, 'organizations'), '/organizations', organizationSchema);
 *
 * It starts with the first page; `more` reads the next one. When the list is read again (the tab
 * becomes visible, the network returns, a change was made), every page that was open is read
 * again from the start.
 *
 * A 403 or 404 takes the rows away, because the person may no longer see them, and only a read that
 * succeeds brings them back. `refused` is called once for each: read again what the list belongs to.
 */
export function useList<T extends Schema>(
  key: readonly string[],
  path: `/${string}`,
  schema: T,
  {
    enabled = true,
    gcTime,
    refused,
  }: {
    /** False while nobody has asked for the list: nothing is read. */
    enabled?: boolean;
    /** How long the rows stay in memory after the list has left the page, in ms. */
    gcTime?: number;
    refused?: () => void;
  } = {},
): PagedList<Page<T>['data'][number]> {
  const cache = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: key,
    enabled,
    // A refusal takes the place of a page. As an error it would stand beside the rows, and the next
    // read without an answer would bring them back.
    queryFn: ({ pageParam, signal }): Promise<Page<T> | ApiError> =>
      requestPage(pageParam === null ? path : `${path}?cursor=${encodeURIComponent(pageParam)}`, {
        schema,
        signal,
      }).catch((failure: unknown) => {
        if (
          failure instanceof ApiError &&
          (failure.code === 'FORBIDDEN' || failure.code === 'NOT_FOUND')
        ) {
          refused?.();
          return failure;
        }
        throw failure;
      }),
    // By default only old rows are read again when a list opens, and their age is told by the
    // device's clock: after it was set back they would count as new for as long as it went back.
    refetchOnMount: 'always',
    initialPageParam: null as string | null,
    getNextPageParam: nextCursor,
    ...(gcTime !== undefined && { gcTime }),
  });
  // Read here, not in `more`: the query tells this component only of what it reads while rendering.
  const { isFetching, isRefetchError, data } = query;
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);
  const refusal = data?.pages.find((page) => page instanceof ApiError);
  return {
    items:
      refusal === undefined
        ? data?.pages.flatMap((page) => (page instanceof ApiError ? [] : page.data))
        : undefined,
    error: query.error ?? refusal ?? null,
    hasMore: query.hasNextPage,
    more: async () => {
      const before = data?.pages.length ?? 0;
      // Not `hasNextPage`: the result of a `refetch` has no such type.
      const isCut = ({ isError, data: now }: Awaited<ReturnType<typeof query.refetch>>) => {
        const last = now?.pages.at(-1);
        return (
          !isError &&
          (now?.pages.length ?? 0) <= before &&
          last !== undefined &&
          nextCursor(last) !== null
        );
      };
      const readWhole = () => query.refetch({ cancelRefetch: false });
      // The next page alone would cancel a read of the whole list, or hide that it failed, and
      // leave its old rows as if they were new.
      let read = await (isFetching || isRefetchError ? readWhole() : query.fetchNextPage());
      // An own change reads the whole list again, which ends the read of the next page without a
      // word. So does leaving the page, and then nothing more is read.
      while (isOpen.current && isCut(read)) {
        read = await (read.isFetching ? readWhole() : query.fetchNextPage());
      }
    },
    again: () => readFailedAgain(cache),
    update: (change) => {
      const changed = (item: Page<T>['data'][number]) => {
        const next = change(item);
        return next === undefined ? [] : [next];
      };
      cache.setQueryData<InfiniteData<Page<T> | ApiError>>(
        key,
        (read) =>
          read && {
            ...read,
            pages: read.pages.map((page) =>
              page instanceof ApiError ? page : { ...page, data: page.data.flatMap(changed) },
            ),
          },
      );
    },
  };
}

/**
 * What "Try again" reads: everything on the page that failed, not one read alone, because a page
 * shows one failure at a time and the next one would only take its place.
 */
export function readFailedAgain(cache: QueryClient) {
  return cache.refetchQueries({
    type: 'active',
    // A list keeps its refusal as a page, so its read does not count as failed.
    predicate: ({ state }) =>
      state.status === 'error' ||
      (state.data as Partial<InfiniteData<unknown>> | undefined)?.pages?.some(
        (page) => page instanceof ApiError,
      ) === true,
  });
}

/** Null after the last page, and after a refusal. */
function nextCursor(page: { meta: { nextCursor: string | null } } | ApiError): string | null {
  return page instanceof ApiError ? null : page.meta.nextCursor;
}

export interface PagedList<Item> {
  /** Every row read so far; undefined before the first answer and after a refusal. */
  readonly items: readonly Item[] | undefined;
  /** Why the last read failed. */
  readonly error: Error | null;
  readonly hasMore: boolean;
  /** Reads the next page; ends when it is there, or when `error` says why it is not. */
  readonly more: () => Promise<void>;
  readonly again: () => Promise<unknown>;
  /** Writes the answer of a change into the rows; undefined takes the row away. */
  readonly update: (change: (item: Item) => Item | undefined) => void;
}
