import { PASSWORD_LENGTH } from '@workaholyx/contracts';
import { Field } from './ui/field';
import { Input } from './ui/input';

const RULE = `${String(PASSWORD_LENGTH.min)} to ${String(PASSWORD_LENGTH.max)} characters`;

/** What a form says at a new password that breaks the rule. */
export const NEW_PASSWORD_ERROR = `Use ${RULE}.`;

/** A password input; one for a new password states its rule. */
export function PasswordField({
  label,
  name,
  autoComplete,
  error,
}: {
  label: string;
  name: string;
  /** Tells password managers whether to fill in a stored password or to offer a new one. */
  autoComplete: 'current-password' | 'new-password';
  error: string | undefined;
}) {
  return (
    <Field
      label={label}
      hint={autoComplete === 'new-password' ? `${RULE}.` : undefined}
      error={error}
    >
      {(control) => (
        <Input type="password" name={name} autoComplete={autoComplete} required {...control} />
      )}
    </Field>
  );
}
