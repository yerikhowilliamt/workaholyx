'use client';

import {
  type CurrentMembershipStatus,
  type CurrentUser,
  type ErrorCode,
  type MembershipStatus,
  type Role,
  workspaceMemberSchema,
} from '@workaholyx/contracts';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ROLE_NAMES } from '../app/(app)/organizations/organization-list';
import { request } from '../lib/api/client';
import { errorText, explain } from '../lib/api/errors';
import type { Schema } from '../lib/api/parse';
import { isLeftAt } from '../lib/forms/use-form';
import { cacheKey } from '../lib/query/keys';
import { useList } from '../lib/query/use-list';
import { useChange } from '../lib/session/change';
import { ConfirmDialog } from './confirm-dialog';
import { List } from './list';
import { MemberRow } from './member-row';
import { Alert } from './ui/alert';

type Command = 'deactivate' | 'reactivate' | 'remove';

/** The commands that take away access, which ask first. */
const ACTIONS = { deactivate: 'Deactivate', remove: 'Remove' } as const;

const DONE = { deactivate: 'deactivated', reactivate: 'reactivated', remove: 'removed' } as const;

const notFound = (name: string) =>
  `${name} could not be found. They may have left or been removed in the meantime.`;

interface Member {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly email?: string;
  readonly role: Role;
  readonly status: CurrentMembershipStatus;
  readonly joinedAt: string;
  readonly deactivatedAt: string | null;
  /** Of a workspace member: their episode in the organization. */
  readonly organizationStatus?: CurrentMembershipStatus;
  readonly reviewerEligible?: boolean;
}

/**
 * The members of an organization or a workspace, with what an owner can do to another member, and
 * with `canReview` choosing the reviewers of a workspace, oneself included.
 * `refused` is called when the API refuses the list: read again what it belongs to.
 */
export function MemberList<Listed extends Schema & { _zod: { output: Member } }>({
  user,
  kind,
  id,
  schema,
  answerSchema,
  questions,
  lastOwner,
  canManage = true,
  canReview = false,
  empty = null,
  refused,
}: {
  user: CurrentUser;
  kind: 'organization' | 'workspace';
  id: string;
  schema: Listed;
  answerSchema: Schema & {
    _output: { status: MembershipStatus; deactivatedAt: string | null };
  };
  /** What follows from each command that asks first. */
  questions: Record<keyof typeof ACTIONS, (member: Listed['_zod']['output']) => string>;
  /** Why the last owner cannot be acted on. */
  lastOwner: (name: string) => string;
  canManage?: boolean;
  canReview?: boolean;
  /** Shown when there is nobody, as in a pending workspace. */
  empty?: ReactNode;
  refused: () => void;
}) {
  const change = useChange(user);
  const [asked, setAsked] = useState<{
    command: keyof typeof ACTIONS;
    member: Listed['_zod']['output'];
    opener: HTMLElement;
  } | null>(null);
  // `row` is where the command was: its button can be gone when the answer arrives.
  const [problem, setProblem] = useState<{ error: unknown; row: Element | null }>();
  const problemRef = useRef<HTMLDivElement>(null);
  // The person can have moved on since the click.
  useEffect(() => {
    if (problem !== undefined && isLeftAt(problem.row)) problemRef.current?.focus();
  }, [problem]);

  const path = `/${kind}s/${id}/members` as const;
  const list = useList(cacheKey({ user }, id, 'members'), path, schema, {
    // The rows name people: each visit shows only what the API has just answered.
    gcTime: 0,
    refused: () => {
      // They name a member too.
      setAsked(null);
      setProblem(undefined);
      refused();
    },
  });

  const send = (command: Command, member: Listed['_zod']['output']) =>
    change(async () => {
      const { name } = member;
      const refusals: Partial<Record<ErrorCode, string>> = {
        LAST_OWNER: lastOwner(name),
        MEMBERSHIP_STATE_CONFLICT: `${name} is already ${command === 'reactivate' ? 'active' : 'deactivated'}.`,
        NOT_FOUND: notFound(name),
      };
      const { status, deactivatedAt } = await request('POST', `${path}/${member.id}/${command}`, {
        schema: answerSchema,
      }).catch(
        explain(
          refusals,
          `We could not find out whether ${name} was ${DONE[command]}. Check the list before you try again.`,
        ),
      );
      list.update((each) => {
        if (each.id !== member.id) return each;
        return status === 'ENDED' ? undefined : { ...each, status, deactivatedAt };
      });
    });

  const ask = (command: keyof typeof ACTIONS, member: Listed['_zod']['output']) => ({
    label: ACTIONS[command],
    run: (opener: HTMLElement) => {
      setProblem(undefined);
      setAsked({ command, member, opener });
    },
  });
  // What asks nothing first says why it failed above the list: the row itself can go away.
  const at = (label: string, command: () => Promise<void>) => ({
    label,
    run: async (opener: HTMLElement) => {
      setProblem(undefined);
      const row = opener.closest('li');
      await command().catch((error: unknown) => {
        setProblem({ error, row });
      });
    },
  });
  const reactivate = (member: Listed['_zod']['output']) =>
    at('Reactivate', () => send('reactivate', member));

  const review = (member: Listed['_zod']['output']) => {
    const { id: episode, name } = member;
    const grant = member.reviewerEligible !== true;
    return at(grant ? 'Make reviewer' : 'Revoke reviewer', () =>
      change(async () => {
        const verb = grant ? 'grant-reviewer' : 'revoke-reviewer';
        const { reviewerEligible } = await request('POST', `${path}/${episode}/${verb}`, {
          schema: workspaceMemberSchema,
        }).catch(
          explain(
            {
              MEMBERSHIP_STATE_CONFLICT: grant
                ? `${name} is already a reviewer.`
                : `${name} is not a reviewer any more.`,
              MEMBERSHIP_DEACTIVATED: `${name} is deactivated, here or in the organization, and cannot become a reviewer now.`,
              NOT_FOUND: notFound(name),
            },
            `We could not find out whether ${name} ${grant ? 'was made' : 'is still'} a reviewer. Check the list before you try again.`,
          ),
        );
        list.update((each) => (each.id === episode ? { ...each, reviewerEligible } : each));
      }),
    );
  };

  return (
    <>
      {/* A command can be answered after the list was refused. */}
      {problem !== undefined && list.items !== undefined && (
        <div ref={problemRef} tabIndex={-1} className="outline-none">
          <Alert tone="danger">{errorText(problem.error)}</Alert>
        </div>
      )}
      <List label="Members" list={list} empty={empty}>
        {(member) => {
          const isSelf = member.userId === user.id;
          const isActive = member.status === 'ACTIVE';
          const isOutside = member.organizationStatus === 'DEACTIVATED';
          // The API refuses a command on oneself; the settings have the way to leave.
          const administer =
            isSelf || !canManage
              ? []
              : [isActive ? ask('deactivate', member) : reactivate(member), ask('remove', member)];
          // Reviewing is not offered to someone who cannot act; taking it away always is.
          const mayReview =
            canReview && (member.reviewerEligible === true || (isActive && !isOutside));
          return (
            <MemberRow
              key={member.id}
              name={member.name}
              {...(member.email !== undefined && { email: member.email })}
              facts={[
                ...(isSelf ? ['You'] : []),
                ROLE_NAMES[member.role],
                ...(isActive ? ['Active'] : []),
                ...(member.reviewerEligible === true ? ['Reviewer'] : []),
              ]}
              joinedAt={member.joinedAt}
              isDeactivated={!isActive}
              isDeactivatedInOrganization={isOutside}
              actions={mayReview ? [review(member), ...administer] : administer}
            />
          );
        }}
      </List>
      {asked !== null && (
        <ConfirmDialog
          title={`${ACTIONS[asked.command]} ${asked.member.name}?`}
          description={questions[asked.command](asked.member)}
          action={ACTIONS[asked.command]}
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
