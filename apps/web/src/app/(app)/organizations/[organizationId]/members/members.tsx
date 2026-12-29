'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  administeredMemberSchema,
  type ErrorCode,
  type OrganizationMember,
  organizationMemberSchema,
} from '@workaholyx/contracts';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../../../../components/confirm-dialog';
import { isLeftAt, List } from '../../../../../components/list';
import { MemberRow } from '../../../../../components/member-row';
import { Alert } from '../../../../../components/ui/alert';
import { request } from '../../../../../lib/api/client';
import { errorText, explain } from '../../../../../lib/api/errors';
import { cacheKey } from '../../../../../lib/query/keys';
import { useList } from '../../../../../lib/query/use-list';
import { useChange } from '../../../../../lib/session/change';
import { ROLE_NAMES } from '../../organization-list';
import { organizationKey, useOrganization } from '../organization';

type Command = 'deactivate' | 'reactivate' | 'remove';

/** The commands that take away access, which ask first. */
const QUESTIONS = {
  deactivate: {
    action: 'Deactivate',
    follows: ({ name, email }: OrganizationMember, organization: string) =>
      `${name} (${email}) can no longer open ${organization} or any of its workspaces until an owner reactivates them. Invitations they have sent that nobody has accepted yet are cancelled for good, also after a reactivation.`,
  },
  remove: {
    action: 'Remove',
    follows: ({ name, email }: OrganizationMember, organization: string) =>
      `${name} (${email}) loses access to ${organization}, and their membership in every workspace of it ends. Invitations they have sent that nobody has accepted yet are cancelled. To come back, they need a new invitation.`,
  },
} as const;

const DONE = { deactivate: 'deactivated', reactivate: 'reactivated', remove: 'removed' } as const;

function refusals(command: Command, name: string): Partial<Record<ErrorCode, string>> {
  return {
    // Whoever sends it is an active owner of the organization, so it is always about a workspace.
    LAST_OWNER: `${name} is the last active owner of a workspace in this organization. That workspace needs another active owner first.`,
    MEMBERSHIP_STATE_CONFLICT: `${name} is already ${command === 'reactivate' ? 'active' : 'deactivated'}.`,
    NOT_FOUND: `${name} could not be found. They may have left or been removed in the meantime.`,
  };
}

export function Members() {
  if (useOrganization().organization.membership.role === 'OWNER') return <MemberList />;
  return <p>Only an owner of the organization can see its members.</p>;
}

function MemberList() {
  const { user, organization } = useOrganization();
  const cache = useQueryClient();
  const change = useChange(user);
  const [asked, setAsked] = useState<{
    command: keyof typeof QUESTIONS;
    member: OrganizationMember;
    opener: HTMLElement;
  } | null>(null);
  const [problem, setProblem] = useState<{ error: unknown; opener: HTMLElement }>();
  const problemRef = useRef<HTMLDivElement>(null);
  // The person can have moved on since the click.
  useEffect(() => {
    if (problem !== undefined && isLeftAt(problem.opener)) problemRef.current?.focus();
  }, [problem]);

  const path = `/organizations/${organization.id}/members` as const;
  const list = useList(
    cacheKey({ user }, organization.id, 'members'),
    path,
    organizationMemberSchema,
    {
      // The rows hold email addresses: each visit shows only what the API has just answered.
      gcTime: 0,
      refused: () => {
        // They name a member too.
        setAsked(null);
        setProblem(undefined);
        void cache.invalidateQueries({
          queryKey: organizationKey(user, organization.id),
          exact: true,
        });
      },
    },
  );

  const send = (command: Command, { id, name }: OrganizationMember) =>
    change(async () => {
      const { status, deactivatedAt } = await request('POST', `${path}/${id}/${command}`, {
        schema: administeredMemberSchema,
      }).catch(
        explain(
          refusals(command, name),
          `We could not find out whether ${name} was ${DONE[command]}. Check the list before you try again.`,
        ),
      );
      list.update((member) => {
        if (member.id !== id) return member;
        return status === 'ENDED' ? undefined : { ...member, status, deactivatedAt };
      });
    });

  const ask = (command: keyof typeof QUESTIONS, member: OrganizationMember) => ({
    label: QUESTIONS[command].action,
    run: (opener: HTMLElement) => {
      setProblem(undefined);
      setAsked({ command, member, opener });
    },
  });
  const reactivate = (member: OrganizationMember) => ({
    label: 'Reactivate',
    run: async (opener: HTMLElement) => {
      setProblem(undefined);
      // Above the list: the row itself can go away.
      await send('reactivate', member).catch((error: unknown) => {
        setProblem({ error, opener });
      });
    },
  });

  return (
    <>
      <p className="text-muted-foreground">
        A member becomes an owner by accepting an invitation as an owner.
      </p>
      {/* A command can be answered after the list was refused. */}
      {problem !== undefined && list.items !== undefined && (
        <div ref={problemRef} tabIndex={-1} className="outline-none">
          <Alert tone="danger">{errorText(problem.error)}</Alert>
        </div>
      )}
      <List label="Members" list={list} empty={null}>
        {(member) => {
          const isSelf = member.userId === user.id;
          const isActive = member.status === 'ACTIVE';
          return (
            <MemberRow
              key={member.id}
              name={member.name}
              email={member.email}
              facts={[
                ...(isSelf ? ['You'] : []),
                ROLE_NAMES[member.role],
                ...(isActive ? ['Active'] : []),
              ]}
              joinedAt={member.joinedAt}
              isDeactivated={!isActive}
              // The API refuses a command on oneself; the settings have the way to leave.
              actions={
                isSelf
                  ? []
                  : [
                      isActive ? ask('deactivate', member) : reactivate(member),
                      ask('remove', member),
                    ]
              }
            />
          );
        }}
      </List>
      {asked !== null && (
        <ConfirmDialog
          title={`${QUESTIONS[asked.command].action} ${asked.member.name}?`}
          description={QUESTIONS[asked.command].follows(asked.member, organization.name)}
          action={QUESTIONS[asked.command].action}
          opener={asked.opener}
          run={() => send(asked.command, asked.member)}
          closed={() => {
            setAsked(null);
          }}
        />
      )}
    </>
  );
}
