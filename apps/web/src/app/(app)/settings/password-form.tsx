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
import { ApiError, explain } from '../../../lib/api/errors';
import { useForm } from '../../../lib/forms/use-form';
import { isSamePerson, refreshSession } from '../../../lib/session/session';

const MESSAGES = {
  currentPassword: 'Enter your current password.',
  newPassword: NEW_PASSWORD_ERROR,
};

const TEXTS = {
  PASSWORD_RESET_REQUIRED:
    'Your password must be reset. Sign out, then use "Forgot your password?" on the sign-in page.',
};

const SAVED = {
  changed: 'Your password is changed. Your other devices are signed out.',
  added: 'Your password is saved. You can now sign in with your email address and this password.',
};

/** A save by this person; `pending` until its request has ended, with or without an answer. */
interface Save {
  readonly userId: string;
  pending: boolean;
}

/**
 * The saves whose result the person has not seen. Outside the component, because the page can be
 * gone when the answer arrives, and what cuts a save off (a sign-out, another tab) also builds it
 * again. Compared with the person on the page: never shown to another account.
 */
let unseen: readonly Save[] = [];

const hasUnseen = (userId: string) => unseen.some((save) => save.userId === userId);

/**
 * Changes the password, or adds one to an account that has none. One form for both, so that what
 * is typed and the explanation stay when another tab has changed which of the two it is.
 */
export function PasswordForm({ user: { id, hasPassword } }: { user: CurrentUser }) {
  const [saved, setSaved] = useState<keyof typeof SAVED>();
  const [unsure, setUnsure] = useState(() => hasUnseen(id));

  const submit = useRef<HTMLButtonElement>(null);

  const save = async (body: object): Promise<void> => {
    setSaved(undefined);
    // Adding asks for no password, so nothing else stops it on the account of another tab.
    if (!hasPassword && !(await isSamePerson(id))) return;
    const own: Save = { userId: id, pending: true };
    unseen = [...unseen, own];
    /**
     * The person sees this answer, which also settles the earlier saves that have ended. A success
     * settles those still under way too: the API lets none that started before it change the
     * password after it.
     */
    const seen = (success: boolean) => {
      if (submit.current === null) return;
      unseen = unseen.filter(({ userId, pending }) => userId !== id || (pending && !success));
    };
    try {
      await request(hasPassword ? 'PUT' : 'POST', '/me/password', { body }).catch(explain(TEXTS));
    } catch (error) {
      own.pending = false;
      const code = error instanceof ApiError ? error.code : null;
      // A 500 can come after the password was saved.
      if (code === null || code === 'INTERNAL_ERROR') setUnsure(true);
      // Refused before anything is looked at, so it says nothing about an earlier save. A save
      // that the 401 of another request cuts off has no code.
      else if (
        code === 'CLIENT_OUTDATED' ||
        code === 'RATE_LIMITED' ||
        code === 'UNAUTHENTICATED'
      ) {
        unseen = unseen.filter((save) => save !== own);
      } else seen(false);
      if (code === 'PASSWORD_ALREADY_SET' || code === 'PASSWORD_NOT_SET') await refreshSession();
      throw error;
    }
    own.pending = false;
    seen(true);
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
            ? 'The result of an earlier request was not shown, so your new password may be saved already. Enter it as your current password first. If it is refused and you do not know your password, sign out and reset it by email.'
            : 'The result of an earlier request was not shown, so your password may be saved already. Save it again to make sure.'}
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
