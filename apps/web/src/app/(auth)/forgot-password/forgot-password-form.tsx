'use client';

import { passwordResetRequestSchema } from '@workaholyx/contracts';
import { useState } from 'react';
import { FormError } from '../../../components/form-error';
import { TextLink } from '../../../components/text-link';
import { Alert } from '../../../components/ui/alert';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { Field } from '../../../components/ui/field';
import { Input } from '../../../components/ui/input';
import { request } from '../../../lib/api/client';
import { useForm } from '../../../lib/forms/use-form';
import { RequireSession } from '../../../lib/session/require-session';

const MESSAGES = { email: 'Enter a valid email address.' };

export function ForgotPasswordForm() {
  const [sent, setSent] = useState(false);
  const form = useForm(passwordResetRequestSchema, MESSAGES, async (body) => {
    await request('POST', '/auth/password-reset', { body });
    setSent(true);
  });
  const failed = form.error !== undefined || form.errors.email !== undefined;
  return (
    <RequireSession audience="signed-out">
      <Card>
        <form {...form.props} className="flex flex-col gap-4">
          <p>Enter your email address to get a link that sets a new password.</p>
          <FormError error={form.error} />
          {/* The same for every address: whether it has an account is not for us to tell. */}
          {sent && !failed && !form.pending && (
            <Alert tone="success">
              If an account with a password uses this address, an email with the link is on its way.
            </Alert>
          )}
          <Field label="Email" error={form.errors.email}>
            {(control) => (
              <Input type="email" name="email" autoComplete="username" required {...control} />
            )}
          </Field>
          <Button type="submit" size="lg" loading={form.pending}>
            Send link
          </Button>
        </form>
      </Card>
      <p>
        <TextLink href="/sign-in">Back to sign in</TextLink>
      </p>
    </RequireSession>
  );
}
