'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type CurrentUser,
  idParamSchema,
  type Organization,
  organizationSchema,
} from '@workaholyx/contracts';
import { notFound, useParams, usePathname } from 'next/navigation';
import { createContext, type ReactNode, useContext, useState } from 'react';
import { PageHeading } from '../../../../components/page-heading';
import { Sections } from '../../../../components/sections';
import { TextLink } from '../../../../components/text-link';
import { Spinner } from '../../../../components/ui/spinner';
import { request } from '../../../../lib/api/client';
import { ApiError } from '../../../../lib/api/errors';
import { cacheKey } from '../../../../lib/query/keys';
import { ReadFailure, RequireSession } from '../../../../lib/session/require-session';
import { ROLE_NAMES } from '../organization-list';

interface Shown {
  readonly user: CurrentUser;
  readonly organization: Organization;
}

const ShownContext = createContext<Shown | null>(null);

/** The organization of the address and the person on the page, for a page inside the layout. */
export function useOrganization(): Shown {
  const shown = useContext(ShownContext);
  if (shown === null) throw new Error('useOrganization() is for the pages of an organization.');
  return shown;
}

export const organizationKey = (user: CurrentUser, id: string) =>
  cacheKey({ user }, id, 'organization');

/**
 * What every page of one organization shares. Its children show only to an active member. A
 * malformed ID, an unknown one and an organization of others give the same 404 page, so that
 * nobody learns from an address that an organization exists.
 */
export function OrganizationPage({ children }: { children: ReactNode }) {
  const { organizationId } = useParams<{ organizationId: string }>();
  return (
    <RequireSession audience="verified">
      {(user) => {
        // Also keeps an address such as `..%2Fme` out of the API's paths.
        const id = idParamSchema.safeParse(organizationId);
        if (!id.success) notFound();
        return (
          <Read user={user} id={id.data}>
            {children}
          </Read>
        );
      }}
    </RequireSession>
  );
}

function Read({ user, id, children }: { user: CurrentUser; id: string; children: ReactNode }) {
  const pathname = usePathname();
  const key = organizationKey(user, id);
  const cache = useQueryClient();
  const [earlier] = useState(() => cache.getQueryState(key)?.dataUpdatedAt ?? 0);
  const { data, dataUpdatedAt, error, isFetchedAfterMount, refetch } = useQuery({
    queryKey: key,
    // A refusal takes the place of what was read before. As an error it would stand beside it, and
    // the next read without an answer would bring the organization back.
    queryFn: ({ signal }) =>
      request('GET', `/organizations/${id}`, { schema: organizationSchema, signal }).catch(
        (failure: unknown) => {
          const code = failure instanceof ApiError ? failure.code : null;
          if (code === 'FORBIDDEN' || code === 'NOT_FOUND') return code;
          throw failure;
        },
      ),
  });

  // A refusal of an earlier visit says nothing about now, so each visit waits for its own answer. A
  // read that fails is none: `isFetchedAfterMount` counts it too.
  const isAnswered = dataUpdatedAt !== earlier;
  if (data === 'NOT_FOUND' && isAnswered) notFound();
  if (data === 'FORBIDDEN' && isAnswered) {
    return (
      <>
        <PageHeading className="text-display-lg">Access suspended</PageHeading>
        <div>
          <p className="text-body-lg">
            Your access to this organization is suspended. An owner of the organization can restore
            it.
          </p>
          <TextLink href="/">Go to the start page</TextLink>
        </div>
      </>
    );
  }
  if (data === undefined || typeof data === 'string') {
    if (error === null || !isFetchedAfterMount) return <Spinner aria-label="Loading" />;
    return (
      <>
        <PageHeading className="text-display-lg">Organization</PageHeading>
        <ReadFailure error={error} again={refetch} />
      </>
    );
  }
  return (
    <>
      <div>
        <TextLink href="/">Organizations</TextLink>
        {/* A new heading for every section: it takes the focus. */}
        <PageHeading key={pathname} className="text-display-lg wrap-anywhere">
          {data.name}
        </PageHeading>
        <p className="text-label text-muted-foreground">
          Your role: {ROLE_NAMES[data.membership.role]}
        </p>
      </div>
      <Sections
        label="Organization"
        items={[
          { href: `/organizations/${id}`, text: 'Overview' },
          ...(data.membership.role === 'OWNER'
            ? [
                { href: `/organizations/${id}/members`, text: 'Members' },
                { href: `/organizations/${id}/invitations`, text: 'Invitations' },
              ]
            : []),
          { href: `/organizations/${id}/settings`, text: 'Settings' },
        ]}
      />
      {error !== null && <ReadFailure error={error} again={refetch} variant="secondary" />}
      <ShownContext value={{ user, organization: data }}>{children}</ShownContext>
    </>
  );
}
