'use client';

import {
  type CurrentUser,
  type Organization,
  organizationSchema,
  type Role,
} from '@workaholyx/contracts';
import { UserX } from 'lucide-react';
import type { ReactNode } from 'react';
import { List, Row } from '../../../components/list';
import { Chip } from '../../../components/ui/alert';
import { cacheKey } from '../../../lib/query/keys';
import { type PagedList, useList } from '../../../lib/query/use-list';

export const ROLE_NAMES: Record<Role, string> = { OWNER: 'Owner', MEMBER: 'Member' };

export const organizationKey = (user: CurrentUser, id: string) =>
  cacheKey({ user }, id, 'organization');

export function useOrganizations(user: CurrentUser): PagedList<Organization> {
  return useList(
    cacheKey({ user }, 'account', 'organizations'),
    '/organizations',
    organizationSchema,
  );
}

/** The person's organizations, oldest membership first. */
export function OrganizationList({
  list,
  empty,
}: {
  list: PagedList<Organization>;
  empty: ReactNode;
}) {
  return (
    <List label="Organizations" list={list} empty={empty}>
      {({ id, name, membership }) => {
        const active = membership.status === 'ACTIVE';
        return (
          <Row
            key={id}
            name={name}
            // The API answers 403 to a deactivated member.
            href={active ? `/organizations/${id}` : undefined}
            meta={ROLE_NAMES[membership.role]}
          >
            {!active && (
              <Chip tone="warning" icon={UserX}>
                Deactivated
              </Chip>
            )}
          </Row>
        );
      }}
    </List>
  );
}
