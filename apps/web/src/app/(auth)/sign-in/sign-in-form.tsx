'use client';

import { currentUserSchema, loginRequestSchema } from '@workaholyx/contracts';
import Link from 'next/link';
import { PasswordField } from '../../../components/password-field';
import { Alert } from '../../../components/ui/alert';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { Field } from '../../../components/ui/field';
import { Input } from '../../../components/ui/input';
import { request } from '../../../lib/api/client';
import { useForm } from '../../../lib/forms/use-form';
import { RequireSession } from '../../../lib/session/require-session';
import { startSession } from '../../../lib/session/session';

const MESSAGES = { email: 'Enter a valid email address.', password: 'Enter your password.' };

export function SignInForm() {
  const form = useForm(loginRequestSchema, MESSAGES, async (body) => {
    startSession(await request('POST', '/auth/login', { body, schema: currentUserSchema }));
  });
  return (
    <RequireSession audience="signed-out">
      <Card>
        <form {...form.props} className="flex flex-col gap-4">
          {form.error !== undefined && (
            <div data-form-error tabIndex={-1} className="outline-none">
              <Alert tone="danger">{form.error}</Alert>
            </div>
          )}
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
      </Card>
      <p className="flex flex-wrap items-center gap-x-1 text-muted-foreground">
        New here?
        <Link
          href="/register"
          className="inline-flex min-h-11 items-center text-foreground underline"
        >
          Create an account
        </Link>
      </p>
    </RequireSession>
  );
}
