'use client';

import { type CurrentUser, type Invitation, invitationSchema } from '@workaholyx/contracts';
import { useEffect, useRef, useState } from 'react';
import { ROLE_NAMES } from '../app/(app)/organizations/organization-list';
import { request } from '../lib/api/client';
import { errorText, explain } from '../lib/api/errors';
import { isLeftAt, useAction } from '../lib/forms/use-form';
import { cacheKey } from '../lib/query/keys';
import { useList } from '../lib/query/use-list';
import { useChange } from '../lib/session/change';
import {
  hasRoleAlready,
  needsOrganizationOwner,
  notKnownWhetherSent,
  TOO_MANY_INVITATIONS,
} from './invite-form';
import { List, Row } from './list';
import { ActionButton, MOMENT } from './member-row';
import { Alert } from './ui/alert';

/**
 * The open invitations of an organization or a workspace, with resend and cancel. The list of an
 * organization also holds those of its workspaces. `refused` is called when the API refuses the
 * list: read again what it belongs to, and take away whatever else names an address.
 */
export function InvitationList({
  user,
  kind,
  id,
  refused,
  onCommand,
  otherCommands,
}: {
  user: CurrentUser;
  kind: 'organization' | 'workspace';
  id: string;
  refused: () => void;
  onCommand: () => void;
  /** How many commands were started outside the list; each one makes its message old. */
  otherCommands: number;
}) {
  const change = useChange(user);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'danger';
    text: string;
    /** Where a command that succeeded was. */
    row?: Element | null;
  }>();
  const noticeRef = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  // The person can have moved on since the click. A success takes the focus from its own row only.
  // A failure takes it from anywhere in the list, where no other command can have started.
  useEffect(() => {
    if (notice === undefined) return;
    const place = notice.tone === 'success' ? (notice.row ?? null) : section.current;
    if (isLeftAt(place)) noticeRef.current?.focus();
  }, [notice]);
  const [seen, setSeen] = useState(otherCommands);
  if (seen !== otherCommands) {
    setSeen(otherCommands);
    setNotice(undefined);
  }

  const list = useList(
    cacheKey({ user }, id, 'invitations'),
    `/${kind}s/${id}/invitations`,
    invitationSchema,
    {
      // The rows hold email addresses: each visit shows only what the API has just answered.
      gcTime: 0,
      refused: () => {
        setNotice(undefined);
        refused();
      },
    },
  );

  const act = async (verb: 'resend' | 'cancel', invitation: Invitation, opener: HTMLElement) => {
    const { email, workspace } = invitation;
    // Now: the button, and with a cancel the row, can be gone when the answer arrives.
    const row = opener.closest('li');
    // The routes of an organization answer 404 for an invitation of its workspaces.
    const scope =
      workspace === null
        ? (`/organizations/${id}` as const)
        : (`/workspaces/${workspace.id}` as const);
    setNotice(undefined);
    onCommand();
    try {
      const answer = await change(async () => {
        const changed = await request('POST', `${scope}/invitations/${invitation.id}/${verb}`, {
          schema: invitationSchema,
        }).catch(
          explain(
            {
              NOT_FOUND: `The invitation for ${email} is no longer open. It was accepted, cancelled, replaced or has expired.`,
              ...(verb === 'resend' && {
                ALREADY_HAS_ROLE: hasRoleAlready(email, workspace?.name ?? 'this organization'),
                RATE_LIMITED: TOO_MANY_INVITATIONS,
                READMISSION_NOT_ALLOWED: needsOrganizationOwner(email),
              }),
            },
            verb === 'resend'
              ? notKnownWhetherSent(email)
              : `We could not find out whether the invitation for ${email} was cancelled. Check the list before you try again.`,
          ),
        );
        // A resend answers with the invitation that replaces this one.
        list.update((each) => {
          if (each.id !== invitation.id) return each;
          return verb === 'resend' ? changed : undefined;
        });
        return changed;
      });
      setNotice({
        tone: 'success',
        row,
        text:
          verb === 'resend'
            ? `A new link is on its way to ${email}. It works until ${MOMENT.format(new Date(answer.expiresAt))}, and the old link no longer works.`
            : `The invitation for ${email} is cancelled. Its link no longer works.`,
      });
    } catch (error) {
      setNotice({ tone: 'danger', text: errorText(error) });
    }
  };
  // One command at a time for the whole list: a second one would replace what the first has to say,
  // or call an invitation closed that the first has just replaced.
  const command = useAction(act);

  return (
    // An address in a message can be longer than a phone is wide.
    <section
      ref={section}
      aria-labelledby="open-invitations"
      className="flex flex-col gap-4 wrap-anywhere"
    >
      <h2 id="open-invitations" className="text-title-lg">
        Open invitations
      </h2>
      {/* A command can be answered after the list was refused. */}
      {notice !== undefined && list.items !== undefined && (
        <div ref={noticeRef} tabIndex={-1} className="outline-none">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      <List
        label="Invitations"
        list={list}
        empty={
          <div className="flex flex-col gap-4">
            <h3 className="text-display-md">No open invitations</h3>
            <p className="text-body-lg text-muted-foreground">
              Invitations that nobody has accepted yet show here.
            </p>
          </div>
        }
      >
        {(invitation) => {
          const { email, role, workspace, expiresAt } = invitation;
          // One address can have several invitations: each button says which one it is for.
          const which = [email, ROLE_NAMES[role], ...(workspace ? [workspace.name] : [])].join(
            ', ',
          );
          return (
            <Row key={invitation.id} name={email}>
              <div className="min-w-0 text-label text-muted-foreground">
                {/* In a workspace every row is of this one. */}
                {kind === 'organization' && workspace !== null && (
                  <p className="wrap-anywhere">Workspace: {workspace.name}</p>
                )}
                <p>
                  {ROLE_NAMES[role]} · Expires{' '}
                  <time dateTime={expiresAt}>{MOMENT.format(new Date(expiresAt))}</time>
                </p>
              </div>
              <div className="flex shrink-0 gap-2 max-md:mt-2 md:ml-auto">
                <ActionButton
                  name={which}
                  label="Resend"
                  run={(opener) => command.run('resend', invitation, opener)}
                />
                <ActionButton
                  name={which}
                  label="Cancel"
                  run={(opener) => command.run('cancel', invitation, opener)}
                />
              </div>
            </Row>
          );
        }}
      </List>
    </section>
  );
}
