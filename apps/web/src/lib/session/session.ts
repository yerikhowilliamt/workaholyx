/**
 * Who is signed in on this tab, as `GET /me` says. Lives in the browser only: the server renders
 * every page as `loading`.
 *
 * Whatever changes the account ends the generation first, so nothing of the old account is left
 * when the new state shows. Only a sign-in or sign-out made here is told to the other tabs: a tab
 * that answered a message or a 401 with a message would set the tabs off against each other.
 */
import { type CurrentUser, currentUserSchema } from '@workaholyx/contracts';
import { useSyncExternalStore } from 'react';
import { clientEvents, request } from '../api/client';
import { ApiError } from '../api/errors';
import { currentGeneration, type Generation, nextGeneration } from './generation';
import { listenToOtherTabs, tellOtherTabs } from './tabs';

export interface SignedIn {
  readonly status: 'unverified' | 'verified';
  readonly user: CurrentUser;
}

export type Session =
  | SignedIn
  | { readonly status: 'loading' }
  | { readonly status: 'signed-out' }
  // Not signed out: we do not know.
  | { readonly status: 'unreachable'; readonly error: unknown };

const LOADING: Session = { status: 'loading' };

let session: Session = LOADING;
let reading = new AbortController();
// What was started last of all that finds out who is signed in: a read, or a change of the session.
let newest = Promise.resolve();
// The last sign-out of this tab, and the generation it asked to end. The API can have ended it
// although no answer, or a 500, arrived; a later 401 then says that the sign-out had worked.
let leaving: { generation: Generation; over: boolean } | undefined;
// The generation that started with a message of another tab.
let told: Generation | undefined;
// Whether the last session ended by a sign-out, here or in another tab.
let asked = false;
// The session cookie of this generation is being replaced; a new generation is never held by it.
let replacing: { readonly generation: Generation; ended: Promise<void> } | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function show(next: Session): void {
  session = next;
  for (const listener of listeners) listener();
}

function showUser(user: CurrentUser): void {
  show({ status: user.emailVerified ? 'verified' : 'unverified', user });
}

export function currentSession(): Session {
  return session;
}

/**
 * Whether the session ended because the person signed out, here or in another tab, also when that
 * had no answer or a 401. False when it ended by itself, and when this tab found out before the
 * other one told it. Says something only while the session is `signed-out`.
 */
export function signOutWasAsked(): boolean {
  return asked;
}

export function useSession(): Session {
  return useSyncExternalStore(subscribe, currentSession, () => LOADING);
}

// What the server renders with; the browser starts in it too, so both build the same page.
const FIRST_GENERATION = currentGeneration();

/** Changes together with the session, so a component keyed by its ID holds one account's state. */
export function useGeneration(): Generation {
  return useSyncExternalStore(subscribe, currentGeneration, () => FIRST_GENERATION);
}

/** Reads `/me` again; a newer read replaces an older one. Never rejects. */
export function refreshSession(): Promise<void> {
  newest = readSession();
  return newest;
}

async function readSession(): Promise<void> {
  const open = leaving?.over === true ? leaving : undefined;
  reading.abort();
  reading = new AbortController();
  const { signal } = reading;
  const generation = currentGeneration().signal;
  try {
    const user = await request('GET', '/me', { schema: currentUserSchema, signal });
    // Asked after a sign-out without an answer had ended, and somebody is there: it had not worked,
    // so a later 401 is not its result.
    if (leaving === open) leaving = undefined;
    // From nobody to somebody is another person too.
    if (session.status === 'signed-out' || ('user' in session && session.user.id !== user.id)) {
      nextGeneration();
    }
    showUser(user);
  } catch (error) {
    if (signal.aborted || generation.aborted) return;
    // endSession() has dealt with it.
    if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') return;
    // A page that is already shown stays: the API still decides every request it makes.
    if (session.status === 'loading' || session.status === 'unreachable') {
      show({ status: 'unreachable', error });
    }
  }
}

/**
 * Whether the session cookie still belongs to the person on the page: another tab can have signed
 * in somebody else. If it does not, the page changes to that person. Rejects when `/me` cannot be
 * read, because then we do not know.
 */
export async function isSamePerson(userId: string): Promise<boolean> {
  const user = await request('GET', '/me', { schema: currentUserSchema });
  if (user.id === userId) return true;
  nextGeneration();
  showUser(user);
  return false;
}

/**
 * Sends a change after which the API answers with a new session cookie for the same person. A read
 * of `/me` with the old cookie beside it would come back as signed out, so none runs meanwhile, and
 * a sign-out waits. Any other request beside it must not be made: its 401 would end the generation.
 * The other tabs are told, because a read of theirs can have met that too.
 *
 * After a failure `/me` is read before this rejects: the change can have been made without its
 * answer arriving.
 */
export async function replaceSession(send: () => Promise<CurrentUser>): Promise<void> {
  const hold = { generation: currentGeneration(), ended: Promise.resolve() };
  reading.abort();
  replacing = hold;
  const done = replace(hold.generation, send);
  // Only that it has ended: its failure is for the caller.
  hold.ended = done.catch(() => undefined);
  newest = hold.ended;
  await done;
}

async function replace(generation: Generation, send: () => Promise<CurrentUser>): Promise<void> {
  try {
    const user = await send();
    replacing = undefined;
    showUser(user);
    tellOtherTabs();
  } catch (error) {
    // The end of the generation has let go already, and another change can hold it by now.
    if (!generation.signal.aborted) {
      replacing = undefined;
      await refreshSession();
    }
    throw error;
  }
}

/** Starts the session of the account a sign-in or registration returned. */
export function startSession(user: CurrentUser): void {
  nextGeneration();
  showUser(user);
  tellOtherTabs();
}

/**
 * Signs out; rejects with the failure when the person is still signed in. When another tab changes
 * the account meanwhile it ends without an error: the page already shows what came of it.
 *
 * Beside `replaceSession` it waits: sent with the old cookie, it would be answered as signed out
 * while the browser gets a new session.
 */
export async function signOut(): Promise<void> {
  const generation = currentGeneration();
  const before = leaving;
  const own = { generation, over: false };
  leaving = own;
  if (replacing?.generation === generation) {
    await replacing.ended;
    // Signed out meanwhile, or somebody else is signed in, whose session is not ours to end.
    if (generation.signal.aborted) {
      leaving = before;
      return;
    }
  }
  try {
    await request('POST', '/auth/logout');
    endSession();
  } catch (error) {
    // Signed out by a 401: this request's own, when an earlier attempt had worked but its answer
    // was lost, or that of a request that ran beside it.
    if (currentSession().status === 'signed-out') return;
    const { aborted } = generation.signal;
    // Refused, so this attempt ended nothing. An earlier one still can have.
    if (!aborted && error instanceof ApiError && ![null, 'INTERNAL_ERROR'].includes(error.code)) {
      leaving = before;
      throw error;
    }
    // It can have worked all the same. The other tabs may have read `/me` before it reached the
    // API, so they are told if the person turns out to be signed out.
    own.generation = currentGeneration();
    await findOut();
    // Only a read after this one closes it: the API can still be at work on the sign-out.
    own.over = true;
    if (!generation.signal.aborted) throw error;
    if ('user' in currentSession()) leaving = undefined;
  }
}

/** Reads `/me` and waits, also for what replaces that read: a focus, a message, another change. */
async function findOut(): Promise<void> {
  if (replacing?.generation !== currentGeneration()) void refreshSession();
  let last: Promise<void> | undefined;
  while (last !== newest) {
    last = newest;
    await last;
  }
}

function endSession(): void {
  const askedHere = leaving?.generation === currentGeneration();
  // The message does not say what happened. A sign-in leaves somebody, a sign-out nobody.
  const askedElsewhere = told === currentGeneration() && !('user' in session);
  leaving = undefined;
  // A later read that finds nobody again says nothing about how the session ended.
  if (session.status !== 'signed-out') asked = askedHere || askedElsewhere;
  if ('user' in session) nextGeneration();
  show({ status: 'signed-out' });
  if (askedHere) tellOtherTabs();
}

/**
 * The account may be another one: leaves the old one before asking which. A sign-out that got no
 * answer before is still open: the other tabs are told if it turns out to have worked.
 */
function startOver(): void {
  const open = leaving?.generation === currentGeneration() ? leaving : undefined;
  nextGeneration();
  if (open !== undefined) open.generation = currentGeneration();
  show(LOADING);
  void refreshSession();
}

/** Reads the session and keeps it current, until the returned function is called. */
export function watchSession(): () => void {
  const onFocus = () => {
    if (replacing?.generation !== currentGeneration()) void refreshSession();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    // Back from the browser's page cache, where the page heard no message.
    if (event.persisted) startOver();
  };
  const stopListening = listenToOtherTabs(() => {
    startOver();
    told = currentGeneration();
  });
  clientEvents.addEventListener('unauthenticated', endSession);
  window.addEventListener('focus', onFocus);
  window.addEventListener('pageshow', onPageShow);
  void refreshSession();
  return () => {
    stopListening();
    clientEvents.removeEventListener('unauthenticated', endSession);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('pageshow', onPageShow);
  };
}
