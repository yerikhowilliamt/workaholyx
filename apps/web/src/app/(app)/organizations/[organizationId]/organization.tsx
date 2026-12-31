'use client';

import { type CurrentUser, type Organization, organizationSchema } from '@workaholyx/contracts';
import { useSelectedLayoutSegment } from 'next/navigation';
import { createContext, type ReactNode, useContext } from 'react';
import { Scope, ScopeAddress, ScopeHead } from '../../../../components/scope';
import { Sections } from '../../../../components/sections';
import { organizationKey, ROLE_NAMES } from '../organization-list';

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

export { organizationKey };

/**
 * What every page of one organization shares. Its children show only to an active member. A
 * malformed ID, an unknown one and an organization of others give the same 404 page.
 */
export function OrganizationPage({ children }: { children: ReactNode }) {
  // The form for a new workspace is no section of the organization: it has a heading of its own.
  const isCreating = useSelectedLayoutSegment() === 'workspaces';
  return (
    <ScopeAddress param="organizationId">
      {(user, id) => (
        <Scope
          kind="organization"
          queryKey={organizationKey(user, id)}
          path={`/organizations/${id}`}
          schema={organizationSchema}
        >
          {(organization, failure) => (
            <>
              {isCreating ? (
                <ScopeHead
                  up={{ href: `/organizations/${id}`, text: organization.name }}
                  title="New workspace"
                />
              ) : (
                <>
                  <ScopeHead up={{ href: '/', text: 'Organizations' }} title={organization.name}>
                    Your role: {ROLE_NAMES[organization.membership.role]}
                  </ScopeHead>
                  <Sections
                    label="Organization"
                    items={[
                      { href: `/organizations/${id}`, text: 'Overview' },
                      ...(organization.membership.role === 'OWNER'
                        ? [
                            { href: `/organizations/${id}/members`, text: 'Members' },
                            { href: `/organizations/${id}/invitations`, text: 'Invitations' },
                          ]
                        : []),
                      { href: `/organizations/${id}/settings`, text: 'Settings' },
                    ]}
                  />
                </>
              )}
              {failure}
              <ShownContext value={{ user, organization }}>{children}</ShownContext>
            </>
          )}
        </Scope>
      )}
    </ScopeAddress>
  );
}
