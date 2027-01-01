// What the pages of one organization or workspace share: the ID of the address, the read with its
// refusals, and the head. A layout nests them:
//
//   <ScopeAddress param="organizationId">
//     {(user, id) => (
//       <Scope kind="organization" queryKey={…} path={`/organizations/${id}`} schema={…}>
//         {(organization, failure) => …the head, then `failure`, then the page}
//       </Scope>
//     )}
//   </ScopeAddress>
'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type CurrentUser, idParamSchema } from '@workaholyx/contracts';
import { notFound, useParams, usePathname } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { request } from '../lib/api/client';
import { ApiError } from '../lib/api/errors';
import type { Schema } from '../lib/api/parse';
import { ReadFailure, RequireSession } from '../lib/session/require-session';
import { PageHeading } from './page-heading';
import { TextLink } from './text-link';
import { Spinner } from './ui/spinner';

const TITLES = { organization: 'Organization', workspace: 'Workspace' };

/** The person on the page and the ID in its address. A malformed ID gives the 404 page. */
export function ScopeAddress({
  param,
  children,
}: {
  /** The name of the address's segment, for example `organizationId`. */
  param: string;
  children: (user: CurrentUser, id: string) => ReactNode;
}) {
  const value = useParams<Record<string, string>>()[param];
  return (
    <RequireSession audience="verified">
      {(user) => {
        // Also keeps an address such as `..%2Fme` out of the API's paths.
        const id = idParamSchema.safeParse(value);
        if (!id.success) notFound();
        return children(user, id.data);
      }}
    </RequireSession>
  );
}

/** The read of one organization or workspace, with a refusal in place of the data. */
export function readScope<T extends Schema>(path: `/${string}`, schema: T) {
  return ({ signal }: { signal: AbortSignal }) =>
    request('GET', path, { schema, signal }).catch((failure: unknown) => {
      const code = failure instanceof ApiError ? failure.code : null;
      if (code === 'FORBIDDEN' || code === 'NOT_FOUND') return code;
      throw failure;
    });
}

/**
 * The read behind `<Scope>`, for a part of a page that says "loading", "gone" and "failed" in its
 * own way. `refusal` is set only by an answer to this visit: one from an earlier visit says nothing
 * about now. `data` is never a refusal. `again` reads everything on the page that failed, not this
 * read alone: a page shows one failure at a time, and the next one would only take its place.
 */
export function useScopeRead<T extends Schema>(
  queryKey: readonly string[],
  path: `/${string}`,
  schema: T,
) {
  const cache = useQueryClient();
  const [earlier] = useState(() => cache.getQueryState(queryKey)?.dataUpdatedAt ?? 0);
  const { data, dataUpdatedAt, error, isFetchedAfterMount } = useQuery({
    queryKey,
    // A clock set back puts what was read before in the future: it would count as fresh, no read
    // would be sent, and the page would wait for the answer of this visit for ever.
    refetchOnMount: 'always',
    // A refusal takes the place of what was read before. As an error it would stand beside it, and
    // the next read without an answer would bring the content back.
    queryFn: readScope(path, schema),
  });
  const isRefusal = data === 'FORBIDDEN' || data === 'NOT_FOUND';
  return {
    data: isRefusal ? undefined : data,
    // A read that fails is no answer: `isFetchedAfterMount` counts it too.
    refusal: isRefusal && dataUpdatedAt !== earlier ? data : undefined,
    error,
    isFetchedAfterMount,
    again: () =>
      cache.refetchQueries({ type: 'active', predicate: ({ state }) => state.status === 'error' }),
  };
}

/**
 * Reads one organization or workspace and shows `children` only when the read is not refused.
 * Otherwise: loading, the 404 page (the API answers so for an unknown ID and for one of others, so
 * nobody learns from an address that it exists), that the access is suspended, or why it could not
 * be read. `failure` is the error of a later read, to show above the content, which stays.
 */
export function Scope<T extends Schema>({
  kind,
  queryKey,
  path,
  schema,
  children,
}: {
  kind: keyof typeof TITLES;
  queryKey: readonly string[];
  path: `/${string}`;
  schema: T;
  children: (data: T['_output'], failure: ReactNode) => ReactNode;
}) {
  const { data, refusal, error, isFetchedAfterMount, again } = useScopeRead(queryKey, path, schema);
  if (refusal === 'NOT_FOUND') notFound();
  if (refusal === 'FORBIDDEN') {
    return (
      <>
        <PageHeading className="text-display-lg">Access suspended</PageHeading>
        <div>
          <p className="text-body-lg">
            Your access to this {kind} is suspended. An owner of the organization can restore it.
          </p>
          <TextLink href="/">Go to the start page</TextLink>
        </div>
      </>
    );
  }
  if (data === undefined) {
    if (error === null || !isFetchedAfterMount) return <Spinner aria-label="Loading" />;
    return (
      <>
        <PageHeading className="text-display-lg">{TITLES[kind]}</PageHeading>
        <ReadFailure error={error} again={again} />
      </>
    );
  }
  return children(
    data,
    error !== null && <ReadFailure error={error} again={again} variant="secondary" />,
  );
}

/** The head of a page of one scope: the way up, the name, and a line about the person. */
export function ScopeHead({
  up,
  title,
  children,
}: {
  up: { readonly href: string; readonly text: string };
  title: string;
  children?: ReactNode;
}) {
  const pathname = usePathname();
  return (
    <div>
      <TextLink href={up.href}>
        <span className="min-w-0 wrap-anywhere">{up.text}</span>
      </TextLink>
      {/* A new heading for every section: it takes the focus. */}
      <PageHeading key={pathname} className="text-display-lg wrap-anywhere">
        {title}
      </PageHeading>
      {children !== undefined && <p className="text-label text-muted-foreground">{children}</p>}
    </div>
  );
}
