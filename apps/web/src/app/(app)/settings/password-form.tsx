'use client';

import {
  addPasswordRequestSchema,
  changePasswordRequestSchema,
  type CurrentUser,
} from '@workaholyx/contracts';
import { useRef, useState } from 'react';
import { FormError } from '../../../components/form-error';
import { NEW_PASSWORD_ERROR, PasswordField } from '../../../components/password-field';
import { Alert } from '../../../components/ui/alert';
import { Button } from '../../../components/ui/button';
import { request } from '../../../lib/api/client';
import { ApiError } from '../../../lib/api/errors';
import { useForm } from '../../../lib/forms/use-form';
import { refreshSession } from '../../../lib/session/session';

const MESSAGES = {
  currentPassword: 'Enter your current password.',
  newPassword: NEW_PASSWORD_ERROR,
};

const SAVED = {
  changed: 'Your password is changed. Your other devices are signed out.',
  added: 'Your password is saved. You can now sign in with your email address and this password.',
};

/**
 * The ID of the person whose last save got no answer, so that nobody knows whether it was kept.
 * Outside the component, because what cuts a save off (a sign-out, another tab) also builds the
 * page again. Compared with the person on the page: it is never shown to another account.
 */
let unanswered: string | null = null;

function noteAnswer(userId: string, answered: boolean): void {
  if (!answered) unanswered = userId;
  else if (unanswered === userId) unanswered = null;
}

/**
 * Changes the password, or adds one to an account that has none. One form for both, so that what
 * is typed and the explanation stay when another tab has changed which of the two it is.
 */
export function PasswordForm({ user: { id, hasPassword } }: { user: CurrentUser }) {
  const [saved, setSaved] = useState<keyof typeof SAVED>();
  const [unsure, setUnsure] = useState(() => unanswered === id);

  const submit = useRef<HTMLButtonElement>(null);

  const save = async (body: object): Promise<void> => {
    setSaved(undefined);
    try {
      await request(hasPassword ? 'PUT' : 'POST', '/me/password', { body });
    } catch (error) {
      const code = error instanceof ApiError ? error.code : null;
      // An outdated page sends nothing, so that refusal answers nothing.
      if (code !== 'CLIENT_OUTDATED') noteAnswer(id, code !== null);
      if (code === null) setUnsure(true);
      if (code === 'PASSWORD_ALREADY_SET' || code === 'PASSWORD_NOT_SET') await refreshSession();
      throw error;
    }
    noteAnswer(id, true);
    setUnsure(false);
    submit.current?.form?.reset();
    setSaved(hasPassword ? 'changed' : 'added');
    if (!hasPassword) await refreshSession();
  };
  const form = useForm(
    hasPassword ? changePasswordRequestSchema : addPasswordRequestSchema,
    MESSAGES,
    save,
  );
  const wrongPassword = form.code === 'INVALID_CREDENTIALS';

  return (
    <form {...form.props} className="flex flex-col gap-4">
      {/* A field that is refused before anything is sent leaves `saved` as it was. */}
      {saved !== undefined && form.code === null && <Alert tone="success">{SAVED[saved]}</Alert>}
      <FormError error={wrongPassword ? undefined : form.error} />
      {unsure && (
        <Alert tone="warning">
          {hasPassword
            ? 'The answer to an earlier request did not arrive, so your new password may be saved already. Enter it as your current password first. If it is refused, enter the one you had before.'
            : 'The answer to an earlier request did not arrive, so your password may not be saved. Save it again.'}
        </Alert>
      )}
      {!hasPassword && <p>Add a password to sign in with your email address too.</p>}
      {hasPassword && (
        <PasswordField
          label="Current password"
          name="currentPassword"
          autoComplete="current-password"
          error={wrongPassword ? 'This is not your current password.' : form.errors.currentPassword}
        />
      )}
      <PasswordField
        label="New password"
        name="newPassword"
        autoComplete="new-password"
        error={form.errors.newPassword}
      />
      <Button ref={submit} type="submit" size="lg" loading={form.pending}>
        {hasPassword ? 'Change password' : 'Add password'}
      </Button>
    </form>
  );
}
