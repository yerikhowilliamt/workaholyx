'use client';

import { type CurrentUser, myInvitationSchema } from '@workaholyx/contracts';
import { List, Row } from '../../components/list';
import { MOMENT } from '../../components/member-row';
import { cacheKey } from '../../lib/query/keys';
import { useList } from '../../lib/query/use-list';
import { ROLE_NAMES } from './organizations/organization-list';

/**
 * The invitations that wait for the person, or nothing. Only the emailed link accepts one: the API
 * gives no token here.
 */
export function MyInvitations({ user }: { user: CurrentUser }) {
  const list = useList(
    cacheKey({ user }, 'account', 'invitations'),
    '/me/invitations',
    myInvitationSchema,
  );
  const waiting = list.items !== undefined && list.items.length > 0;
  if (!waiting && list.error === null) return null;
  return (
    <section aria-labelledby="my-invitations" className="flex flex-col gap-4">
      <h2 id="my-invitations" className="text-title-lg">
        Your invitations
      </h2>
      {waiting && (
        <p className="text-muted-foreground">
          To accept an invitation, open the link in the email it came with.
        </p>
      )}
      <List label="Your invitations" list={list} empty={null}>
        {({ id, organization, workspace, role, expiresAt }) => (
          <Row key={id} name={organization.name}>
            <div className="min-w-0 text-label text-muted-foreground">
              {workspace !== null && <p className="wrap-anywhere">Workspace: {workspace.name}</p>}
              <p>
                {ROLE_NAMES[role]} · Expires{' '}
                <time dateTime={expiresAt}>{MOMENT.format(new Date(expiresAt))}</time>
              </p>
            </div>
          </Row>
        )}
      </List>
    </section>
  );
}
