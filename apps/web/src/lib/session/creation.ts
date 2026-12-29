// For a form that creates something the API cannot tell apart from a second one: it remembers a
// request whose result nobody saw, so that the form can say that the thing may exist already.
//
//   const { unsure, change } = useCreation(user);
//   await change(() => request('POST', …, { body, schema }).catch(explain({}, UNKNOWN)));
'use client';

import type { CurrentUser } from '@workaholyx/contracts';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ApiError } from '../api/errors';
import { useChange } from './change';

/** A request to create; `pending` until it has ended, with or without an answer. */
interface Note {
  readonly userId: string;
  /** The address of its form. */
  readonly page: string;
  pending: boolean;
}

/**
 * The requests that are under way, or whose result was lost and that the person has not left yet.
 * Outside the component, because the page can be gone when the answer arrives, and what cuts a
 * request off (a sign-out, another tab) also builds the form again. Compared with the person on
 * the page: never shown to another account.
 */
let unseen: readonly Note[] = [];

/**
 * `unsure` says that a request of this person from this address may have created something.
 * `change` is `useChange(user)` that also notes the request: before anything is sent, so that the
 * note is there when the form is opened again meanwhile.
 */
export function useCreation(user: CurrentUser) {
  const send = useChange(user);
  // An ID in the address can be written in capitals.
  const address = usePathname().toLowerCase();
  const [page] = useState(address);
  const [unsure, setUnsure] = useState(() =>
    unseen.some((note) => note.userId === user.id && note.page === page),
  );
  useEffect(
    () => () => {
      // Not when the page is only built again. A request under way can still be lost.
      if (window.location.pathname.toLowerCase() === page) return;
      unseen = unseen.filter(
        (note) => note.pending || note.userId !== user.id || note.page !== page,
      );
    },
    [user.id, page],
  );

  async function change<T>(create: () => Promise<T>): Promise<T> {
    const own: Note = { userId: user.id, page, pending: true };
    unseen = [...unseen, own];
    const forget = () => {
      unseen = unseen.filter((note) => note !== own);
    };
    let sent = false;
    const made = await send(() => {
      sent = true;
      return create();
    }).catch((error: unknown) => {
      own.pending = false;
      const code = error instanceof ApiError ? error.code : null;
      // Sent, and no code (also when cut off) or a 500: it can have been created.
      if (!sent || (code !== null && code !== 'INTERNAL_ERROR')) forget();
      else setUnsure(true);
      throw error;
    });
    forget();
    return made;
  }

  return { unsure, change };
}
