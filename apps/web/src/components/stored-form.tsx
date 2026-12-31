'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { Schema } from '../lib/api/parse';
import { checked, useRawForm } from '../lib/forms/use-form';
import { FormError } from './form-error';
import { Alert } from './ui/alert';
import { Button } from './ui/button';

/** A text for each field, by its name. */
type Texts = Readonly<Record<string, string>>;
type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/**
 * A form over values that are stored already, and that somebody else can change meanwhile:
 *
 *   <StoredForm schema={…} messages={…} source={organization} textsOf={textsOf} save={…}>
 *     {(errors) => <Fields errors={errors} stored={organization} />}
 *   </StoredForm>
 *
 * Only the fields the person has changed are checked and sent. The others follow `source`, which
 * holds them whenever it is read again. `save` sends the body and returns the new `source`; give
 * `textsOf` and `source` a stable identity, or the fields follow at every render. A select must
 * not take away an option it has offered: the browser would choose another one, as if the person
 * had.
 */
export function StoredForm<Source>({
  schema,
  messages,
  source,
  textsOf,
  save,
  children,
}: {
  schema: Schema;
  messages: Texts;
  source: Source;
  /** The stored text of every field. */
  textsOf: (source: Source) => Texts;
  save: (body: Record<string, unknown>) => Promise<Source>;
  /** The fields, filled with the stored values through `defaultValue`. */
  children: (errors: Partial<Texts>) => ReactNode;
}) {
  const [result, setResult] = useState<'saved' | 'unchanged'>();
  const submit = useRef<HTMLButtonElement>(null);
  // What each field held before the person changed it. React changes no field after its first
  // render, so the fields follow `source` here.
  const start = useRef<Texts>(undefined);
  useEffect(() => {
    const form = submit.current?.form;
    if (!form) return;
    const stored = shown(form, textsOf(source));
    start.current = follow(form, start.current ?? stored, stored);
  }, [source, textsOf]);

  const form = useRawForm(messages, async () => {
    setResult(undefined);
    const form = submit.current?.form;
    if (!form || !start.current) return;
    const before = start.current;
    const stored = shown(form, textsOf(source));
    const sent: Texts = Object.fromEntries(
      Object.keys(stored).map((name) => [name, fieldNamed(form, name).value]),
    );
    // Another owner can have changed the rest meanwhile.
    const isChanged = (name: string, text: unknown) =>
      text !== before[name] && text !== stored[name];
    const typed = Object.entries(sent).filter(([name, text]) => isChanged(name, text));
    // Checked as they will be sent: the schema can trim a text back to what is stored.
    const body = Object.fromEntries(
      typed.length === 0
        ? []
        : Object.entries(
            checked(schema, Object.fromEntries(typed)) as Record<string, unknown>,
          ).filter(([name, value]) => isChanged(name, value ?? '')),
    );
    if (Object.keys(body).length === 0) {
      start.current = follow(form, sent, stored);
      setResult('unchanged');
      return;
    }
    const saved = await save(body);
    // Not what the person has typed since they sent it.
    start.current = follow(form, sent, shown(form, textsOf(saved)));
    setResult('saved');
  });

  return (
    <form {...form.props} className="flex flex-col gap-4">
      {result === 'saved' && <Alert tone="success">Your changes are saved.</Alert>}
      {result === 'unchanged' && <Alert tone="info">There are no changes to save.</Alert>}
      <FormError error={form.error} />
      {children(form.errors)}
      <Button ref={submit} type="submit" size="lg" loading={form.pending}>
        Save changes
      </Button>
    </form>
  );
}

function fieldNamed(form: HTMLFormElement, name: string): Control {
  return form.elements.namedItem(name) as Control;
}

/** The texts as their fields show them, so that an untouched field equals its stored value. */
function shown(form: HTMLFormElement, texts: Texts): Texts {
  return Object.fromEntries(
    Object.entries(texts).map(([name, text]) => {
      const field = fieldNamed(form, name);
      // A one-line field drops line breaks; a textarea turns every one into `\n`.
      if (field instanceof HTMLInputElement) return [name, text.replace(/[\r\n]/g, '')];
      if (field instanceof HTMLTextAreaElement) return [name, text.replace(/\r\n?/g, '\n')];
      return [name, text];
    }),
  );
}

/**
 * Shows the stored value in every field that still holds the text of `start`; what the person has
 * typed stays. Returns the text each field starts from now.
 *
 * A select takes only a value it offers. The answer of a save can name one that is not rendered
 * yet: the field then keeps its choice, which still counts as untouched, and takes the value the
 * next time `source` is followed.
 */
function follow(form: HTMLFormElement, start: Texts, stored: Texts): Texts {
  const next: Record<string, string> = { ...start };
  for (const [name, text] of Object.entries(stored)) {
    const field = fieldNamed(form, name);
    const held = field.value;
    if (held === start[name]) {
      field.value = text;
      // Left alone, the browser would choose the first option when the options change.
      if (field.value !== text) field.value = held;
    }
    if (field.value === text) next[name] = text;
  }
  return next;
}
