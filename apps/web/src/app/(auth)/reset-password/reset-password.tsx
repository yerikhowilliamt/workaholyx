'use client';

import { passwordResetConfirmRequestSchema } from '@workaholyx/contracts';
import { EmailedLink } from '../../../components/emailed-link';
import { FormError } from '../../../components/form-error';
import { NEW_PASSWORD_ERROR, PasswordField } from '../../../components/password-field';
import { TextLink } from '../../../components/text-link';
import { Button } from '../../../components/ui/button';
import { request } from '../../../lib/api/client';
import { spendLink } from '../../../lib/emailed-token';
import { useForm } from '../../../lib/forms/use-form';
import { refreshSession } from '../../../lib/session/session';

const SIGN_IN = <TextLink href="/sign-in">Sign in</TextLink>;

export function ResetPassword() {
  return (
    <EmailedLink
      path="/reset-password"
      title="Choose a new password"
      used={{
        title: 'Password changed',
        content: (
          <>
            <p>Sign in with your new password.</p>
            {SIGN_IN}
          </>
        ),
      }}
      invalid={
        <>
          <p>
            Open the link in the email again first. If this page comes back, the link may have
            expired or been used already. If you have set a new password with it, sign in. If not,
            request a new link. Anyone signed in on this browser has to sign out first.
          </p>
          <div className="flex flex-wrap gap-x-4">
            <TextLink href="/forgot-password">Request a new link</TextLink>
            {SIGN_IN}
          </div>
        </>
      }
      unsure={
        <>
          <p>
            The answer to your request did not arrive, so your new password may be saved already.
            Try to sign in with it first. If that does not work, open the link in the email again
            and save it once more. Anyone signed in on this browser has to sign out first.
          </p>
          {SIGN_IN}
        </>
      }
    >
      {(token) => <NewPassword token={token} />}
    </EmailedLink>
  );
}

const FORM = passwordResetConfirmRequestSchema.pick({ newPassword: true });

function NewPassword({ token }: { token: string }) {
  const form = useForm(FORM, { newPassword: NEW_PASSWORD_ERROR }, async ({ newPassword }) => {
    await spendLink(() =>
      request('POST', '/auth/password-reset/confirm', { body: { token, newPassword } }),
    );
    // The reset has ended every session of the person, this browser's too if it was theirs.
    await refreshSession();
  });
  return (
    <form {...form.props} className="flex flex-col gap-4">
      <FormError error={form.error} />
      <PasswordField
        label="New password"
        name="newPassword"
        autoComplete="new-password"
        error={form.errors.newPassword}
      />
      <Button type="submit" size="lg" loading={form.pending}>
        Save password
      </Button>
    </form>
  );
}
