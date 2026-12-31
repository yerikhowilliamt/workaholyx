import { type SubmitEvent, useEffect, useRef, useState } from 'react';
import { ApiError, errorText } from '../api/errors';
import type { Schema } from '../api/parse';

/**
 * An action started by a person, with what its button and its error need. Give `pending` to the
 * button's `loading`. While one runs, another start is ignored, so an answer of Google that comes
 * twice, or beside a form, sends nothing.
 */
export function useAction<Args extends unknown[]>(action: (...args: Args) => Promise<void>) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const running = useRef(false);
  const run = async (...args: Args): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setFailure(undefined);
    await action(...args).catch(setFailure);
    running.current = false;
    setPending(false);
  };
  return { pending, failure, run };
}

/**
 * Whether the focus is still in `place`, where a command was started, or nowhere; the person can
 * have moved on since. A place is more than the button clicked: Safari gives the focus to its row.
 */
export function isLeftAt(place: Element | null): boolean {
  const { activeElement, body } = document;
  return activeElement === body || (place?.contains(activeElement) ?? false);
}

/** What to say at each field, by its name, when its value is refused. */
type Messages = Readonly<Record<string, string>>;

/** The messages of the fields a validation, here or by the API, has refused. */
export function fieldErrors(failure: unknown, messages: Messages): Partial<Messages> {
  if (!(failure instanceof ApiError) || failure.code !== 'VALIDATION_ERROR') return {};
  const refused = new Set(failure.errors.map(({ field }) => field));
  return Object.fromEntries(
    Object.entries(messages).filter(([name]) => refused.has(`body.${name}`)),
  );
}

/** The form's values as the schema returns them; throws the refusal the API would answer with. */
export function checked<T extends Schema>(schema: T, values: unknown): T['_output'] {
  const result = schema.safeParse(values);
  if (result.success) return result.data;
  throw new ApiError(400, {
    code: 'VALIDATION_ERROR',
    errors: result.error.issues.map(({ path, message }) => ({
      code: 'VALIDATION_ERROR',
      field: ['body', ...path].join('.'),
      message,
    })),
  });
}

/**
 * A form that checks its values against the request's schema before `send` gets them:
 *
 *   const form = useForm(loginRequestSchema, { email: 'Enter …' }, async (values) => { … });
 *   <form {...form.props}> … <Button type="submit" loading={form.pending}>
 *
 * The inputs keep their own values and are found by `name`, so what a password manager fills in
 * counts. `errors` belongs at the fields and `error` above them, in an element with
 * `data-form-error` and `tabIndex={-1}`: the focus moves to the first of them, unless the person
 * has left the form while the answer was on its way.
 */
export function useForm<T extends Schema>(
  schema: T,
  messages: Messages,
  send: (values: T['_output']) => Promise<void>,
) {
  return useRawForm(messages, async (values) => {
    await send(checked(schema, values));
  });
}

/** `useForm` without a check: `send` gets the values as they are and checks what it sends. */
export function useRawForm(
  messages: Messages,
  send: (values: Record<string, FormDataEntryValue>) => Promise<void>,
) {
  const ref = useRef<HTMLFormElement>(null);
  const submitted = useRef(false);
  const { pending, failure, run } = useAction((action: () => Promise<void>) => action());
  useEffect(() => {
    if (failure === undefined) return;
    // A person who went on to another part of the page is not pulled back. An action started
    // outside the form (Google's button) still has the focus there, so it is always moved.
    if (submitted.current && !isLeftAt(ref.current)) return;
    ref.current?.querySelector<HTMLElement>('[data-form-error], [aria-invalid]')?.focus();
  }, [failure]);

  const errors = fieldErrors(failure, messages);
  const atFields = Object.keys(errors).length > 0;
  return {
    pending,
    /** Another way to the same end: it shares `pending` and shows its failure as the form's. */
    run: (action: () => Promise<void>) => {
      submitted.current = false;
      return run(action);
    },
    errors,
    error: failure === undefined || atFields ? undefined : errorText(failure),
    /** For a refusal that needs more than its text. */
    code: failure instanceof ApiError ? failure.code : null,
    props: {
      ref,
      // A form the browser sends by itself would otherwise put the password in the address.
      method: 'post',
      // The browser's own messages would come before ours and look different in every browser.
      noValidate: true,
      onSubmit: (event: SubmitEvent<HTMLFormElement>) => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(event.currentTarget));
        submitted.current = true;
        void run(async () => {
          await send(values);
        });
      },
    },
  };
}
