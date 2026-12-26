'use client';

import { currentUserSchema, registerRequestSchema, TEXT_LIMITS } from '@workaholyx/contracts';
import { FormError } from '../../../components/form-error';
import { GoogleSignIn } from '../../../components/google-button';
import { NEW_PASSWORD_ERROR, PasswordField } from '../../../components/password-field';
import { TextLink } from '../../../components/text-link';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { Field } from '../../../components/ui/field';
import { Input } from '../../../components/ui/input';
import { request } from '../../../lib/api/client';
import { explain } from '../../../lib/api/errors';
import { useForm } from '../../../lib/forms/use-form';
import { RequireSession } from '../../../lib/session/require-session';
import { startSession } from '../../../lib/session/session';

const MESSAGES = {
  name: `Enter your name, at most ${String(TEXT_LIMITS.userName)} characters.`,
  email: 'Enter a valid email address.',
  password: NEW_PASSWORD_ERROR,
};

const UNKNOWN =
  'The result was not shown, so your account may have been created already. Try to sign in to make sure.';

export function RegisterForm({ googleClientId }: { googleClientId: string | undefined }) {
  const form = useForm(registerRequestSchema, MESSAGES, async (body) => {
    startSession(
      await request('POST', '/auth/register', { body, schema: currentUserSchema }).catch(
        explain({}, UNKNOWN),
      ),
    );
  });
  return (
    <RequireSession audience="signed-out">
      <Card>
        <form {...form.props} className="flex flex-col gap-4">
          <FormError error={form.error} />
          <Field label="Name" error={form.errors.name}>
            {(control) => <Input name="name" autoComplete="name" required {...control} />}
          </Field>
          <Field label="Email" error={form.errors.email}>
            {(control) => (
              <Input type="email" name="email" autoComplete="username" required {...control} />
            )}
          </Field>
          <PasswordField
            label="Password"
            name="password"
            autoComplete="new-password"
            error={form.errors.password}
          />
          <Button type="submit" size="lg" loading={form.pending}>
            Create account
          </Button>
        </form>
        <GoogleSignIn clientId={googleClientId} label="signup_with" run={form.run} />
      </Card>
      <p className="flex flex-wrap items-center gap-x-1 text-muted-foreground">
        Already have an account?
        <TextLink href="/sign-in">Sign in</TextLink>
      </p>
    </RequireSession>
  );
}
