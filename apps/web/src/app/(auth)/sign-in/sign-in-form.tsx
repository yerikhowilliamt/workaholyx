'use client';

import { currentUserSchema, loginRequestSchema } from '@workaholyx/contracts';
import { FormError } from '../../../components/form-error';
import { GoogleSignIn } from '../../../components/google-button';
import { PasswordField } from '../../../components/password-field';
import { TextLink } from '../../../components/text-link';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { Field } from '../../../components/ui/field';
import { Input } from '../../../components/ui/input';
import { request } from '../../../lib/api/client';
import { useForm } from '../../../lib/forms/use-form';
import { RequireSession } from '../../../lib/session/require-session';
import { startSession } from '../../../lib/session/session';

const MESSAGES = { email: 'Enter a valid email address.', password: 'Enter your password.' };

export function SignInForm({ googleClientId }: { googleClientId: string | undefined }) {
  const form = useForm(loginRequestSchema, MESSAGES, async (body) => {
    startSession(await request('POST', '/auth/login', { body, schema: currentUserSchema }));
  });
  return (
    <RequireSession audience="signed-out">
      <Card>
        <form {...form.props} className="flex flex-col gap-4">
          <FormError
            error={form.error}
            action={
              form.code === 'PASSWORD_RESET_REQUIRED' && (
                <TextLink href="/forgot-password">Set a new password</TextLink>
              )
            }
          />
          <Field label="Email" error={form.errors.email}>
            {(control) => (
              <Input type="email" name="email" autoComplete="username" required {...control} />
            )}
          </Field>
          <PasswordField
            label="Password"
            name="password"
            autoComplete="current-password"
            error={form.errors.password}
          />
          <Button type="submit" size="lg" loading={form.pending}>
            Sign in
          </Button>
        </form>
        <GoogleSignIn clientId={googleClientId} label="signin_with" run={form.run} />
      </Card>
      <p>
        <TextLink href="/forgot-password">Forgot your password?</TextLink>
      </p>
      <p className="flex flex-wrap items-center gap-x-1 text-muted-foreground">
        New here?
        <TextLink href="/register">Create an account</TextLink>
      </p>
    </RequireSession>
  );
}
