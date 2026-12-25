/**
 * The token of an emailed link, `/verify-email#token=…`: a secret that works once. It is taken out
 * of the address before the app starts, because the router copies the address it starts with, the
 * fragment included, and writes it back later. From then on it is in this module only: never in
 * storage, and not in a component, which a sign-in or sign-out in another tab builds again.
 */
import { ApiError } from './api/errors';

/** The pages emailed links open. On any other page a token is dropped. */
const PATHS = ['/verify-email', '/reset-password'] as const;
export type EmailedLinkPath = (typeof PATHS)[number];

export type EmailedLink =
  // The token as the address held it: its form is not checked.
  | { readonly status: 'ready'; readonly token: string }
  | { readonly status: 'used' }
  // Refused by the API, or no link was opened.
  | { readonly status: 'invalid' };

const INVALID: EmailedLink = { status: 'invalid' };

let owner: EmailedLinkPath | undefined;
let link: EmailedLink = INVALID;
const listeners = new Set<() => void>();

export function subscribeToLink(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function show(next: EmailedLink): void {
  link = next;
  for (const listener of listeners) listener();
}

/** The link this page was opened with; `invalid` when it was another page's. */
export function linkOf(path: EmailedLinkPath): EmailedLink {
  return path === owner ? link : INVALID;
}

/** Forgets the token, so that nobody can come back to it with the back button. */
export function forgetLink(): void {
  show(INVALID);
}

/**
 * Sends the request that uses the link up. Only a success and `TOKEN_INVALID` end the link; any
 * other failure is thrown and leaves the token for another attempt.
 */
export async function spendLink(send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'TOKEN_INVALID') throw error;
    show(INVALID);
    return;
  }
  show({ status: 'used' });
}

function tokenInAddress(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get('token');
}

/** Runs once per load, on every page, before the router reads the address. */
export function takeEmailedToken(): void {
  // Another link pasted into this tab changes the fragment only, which loads nothing.
  window.addEventListener('hashchange', () => {
    if (tokenInAddress() !== null) window.location.reload();
  });
  const token = tokenInAddress();
  if (token === null) return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', pathname + search);
  owner = PATHS.find((path) => path === pathname);
  link = { status: 'ready', token };
}
