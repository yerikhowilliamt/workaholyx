'use client';

import {
  createInvitationRequestSchema,
  type CurrentUser,
  invitationSchema,
  type Role,
} from '@workaholyx/contracts';
import { useEffect, useRef, useState } from 'react';
import { requestAnswer } from '../lib/api/client';
import { explain } from '../lib/api/errors';
import { useForm } from '../lib/forms/use-form';
import { useChange } from '../lib/session/change';
import { FormError } from './form-error';
import { MOMENT } from './member-row';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Field } from './ui/field';
import { Input } from './ui/input';
import { Select } from './ui/select';

const MESSAGES = { email: 'Enter a valid email address.' };

const AS: Record<Role, string> = { OWNER: 'an owner', MEMBER: 'a member' };

export const TOO_MANY_INVITATIONS = 'Too many invitations in a short time.';

export const hasRoleAlready = (email: string, where: string) =>
  `${email} is already a member or an owner of ${where}.`;

export const needsOrganizationOwner = (email: string) =>
  `${email} was removed from this organization. Only an owner of the organization can invite them again.`;

export const notKnownWhetherSent = (email: string) =>
  `We could not find out whether the invitation to ${email} was sent. It may be on its way. Check the list before you try again.`;

/** Invites an address into an organization or a workspace, and says whether an email was sent. */
export function InviteForm({
  user,
  kind,
  id,
  ownersOnly = false,
  onCommand,
  otherCommands,
}: {
  user: CurrentUser;
  kind: 'organization' | 'workspace';
  id: string;
  /** A workspace without an owner yet takes no other role. */
  ownersOnly?: boolean;
  onCommand: () => void;
  /** How many commands were started outside the form; each one makes its message old. */
  otherCommands: number;
}) {
  const change = useChange(user);
  const usual: Role = ownersOnly ? 'OWNER' : 'MEMBER';
  const [sent, setSent] = useState<{ tone: 'success' | 'info'; text: string }>();
  const submit = useRef<HTMLButtonElement>(null);
  const [isOld, setOld] = useState(false);
  // A select keeps its choice when its options change: once the workspace has its owner, the role
  // starts at Member again. The element stays, and with it the focus and what was typed.
  useEffect(() => {
    const role = submit.current?.form?.elements.namedItem('role');
    if (role instanceof HTMLSelectElement) role.value = usual;
  }, [usual]);

  const form = useForm(createInvitationRequestSchema, MESSAGES, async (body) => {
    setSent(undefined);
    setOld(false);
    onCommand();
    const fields = submit.current?.form?.elements;
    if (!fields) return;
    const email = fields.namedItem('email') as HTMLInputElement;
    const role = fields.namedItem('role') as HTMLSelectElement;
    const typed = { email: email.value, role: role.value };
    const { status, data } = await change(() =>
      requestAnswer('POST', `/${kind}s/${id}/invitations`, {
        body,
        schema: invitationSchema,
      }).catch(
        explain(
          {
            ALREADY_HAS_ROLE: hasRoleAlready(body.email, `this ${kind}`),
            RATE_LIMITED: TOO_MANY_INVITATIONS,
            READMISSION_NOT_ALLOWED: needsOrganizationOwner(body.email),
          },
          notKnownWhetherSent(body.email),
        ),
      ),
    );
    // Not what the person has typed or chosen since they sent it.
    if (email.value === typed.email) email.value = '';
    if (role.value === typed.role) role.value = usual;
    // 200 is the invitation that was there already, for which the API sends no email (FR-02).
    setSent(
      status === 201
        ? {
            tone: 'success',
            text: `${data.email} is invited as ${AS[data.role]}. The email is on its way, and its link works until ${MOMENT.format(new Date(data.expiresAt))}.`,
          }
        : {
            tone: 'info',
            text: `${data.email} already has an open invitation as ${AS[data.role]}, so no new email was sent. Resend in the list below sends a new link.`,
          },
    );
  });

  const [seen, setSeen] = useState(otherCommands);
  if (seen !== otherCommands) {
    setSeen(otherCommands);
    setSent(undefined);
    // The failure of a request that is still on its way has yet to be said.
    if (!form.pending) setOld(true);
  }

  return (
    // An address in a message can be longer than a phone is wide.
    <section aria-labelledby="invite" className="flex flex-col gap-4 wrap-anywhere">
      <h2 id="invite" className="text-title-lg">
        Invite someone
      </h2>
      <form {...form.props} className="flex flex-col gap-4">
        {/* A field refused before anything is sent leaves this: it names its own address. */}
        {sent !== undefined && <Alert tone={sent.tone}>{sent.text}</Alert>}
        <FormError error={isOld ? undefined : form.error} />
        {ownersOnly && (
          <p className="text-muted-foreground">
            This workspace becomes active when its first owner accepts. Until then you can invite
            owners only.
          </p>
        )}
        <Field label="Email" error={form.errors.email}>
          {(control) => <Input name="email" type="email" autoComplete="off" {...control} />}
        </Field>
        <Field label="Role">
          {(control) => (
            <Select name="role" defaultValue={usual} {...control}>
              {!ownersOnly && <option value="MEMBER">Member</option>}
              <option value="OWNER">Owner</option>
            </Select>
          )}
        </Field>
        <Button ref={submit} type="submit" size="lg" loading={form.pending}>
          Send invitation
        </Button>
      </form>
    </section>
  );
}
