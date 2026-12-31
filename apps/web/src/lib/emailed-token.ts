/**
 * The token of an emailed link, `/verify-email#token=…`: a secret that works once. It is taken out
 * of the address before the app starts, because the router copies the address it starts with, the
 * fragment included, and writes it back later. From then on the app keeps it in this module only:
 * never in storage, and not in a component, which a sign-in or sign-out in another tab builds
 * again. The browser keeps the address it loaded in the page's performance entries, which no code
 * can clear, until the next load.
 */
import { ApiError } from './api/errors';

/** The pages emailed links open. On any other page a token is dropped. */
const PATHS = ['/verify-email', '/reset-password', '/accept-invitation'] as const;
export type EmailedLinkPath = (typeof PATHS)[number];

export type EmailedLink =
  // The token as the address held it: its form is not checked. `unsure`: the result of a request
  // with it is not known, so it may have been used.
  | { readonly status: 'ready'; readonly token: string; readonly unsure: boolean }
  | { readonly status: 'used' }
  // Another link was opened in the tab, and the page is about to be loaded for it.
  | { readonly status: 'replaced' }
  // Refused by the API, or no link was opened.
  | { readonly status: 'invalid' };

const INVALID: EmailedLink = { status: 'invalid' };

let opened: { readonly path: EmailedLinkPath; readonly link: EmailedLink } | undefined;
const listeners = new Set<() => void>();

export function subscribeToLink(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function show(next: typeof opened): void {
  opened = next;
  for (const listener of listeners) listener();
}

/** The link this page was opened with; `invalid` when it was another page's. */
export function linkOf(path: EmailedLinkPath): EmailedLink {
  return path === opened?.path ? opened.link : INVALID;
}

/** Forgets the token, so that nobody can come back to it with the back button. */
export function forgetLink(): void {
  show(undefined);
}

/**
 * Sends the request that uses the link up, and returns its answer. Sends nothing and returns
 * undefined when the page holds the link no more: the account is checked between the click and this
 * call, and the person can have left the page or opened another link. Only a success and
 * `TOKEN_INVALID` end the link; `TOKEN_INVALID` returns undefined. Any other failure is thrown and
 * leaves the token for another attempt. After one that does not say what the API has done the link
 * is `unsure`: no answer, one we cannot read, a 500, or the end of the generation, which cuts the
 * request off.
 */
export async function spendLink<T>(send: () => Promise<T>): Promise<T | undefined> {
  const sent = opened;
  if (sent?.link.status !== 'ready') return undefined;
  const settle = (link: EmailedLink) => {
    // The person may have left the page, which has forgotten the link, or opened another one.
    if (holds(sent)) show({ path: sent.path, link });
  };
  let answer: T;
  try {
    answer = await send();
  } catch (error) {
    const code = error instanceof ApiError ? error.code : null;
    if (code === 'TOKEN_INVALID') {
      settle(INVALID);
      return undefined;
    }
    if (code === null || code === 'INTERNAL_ERROR') {
      settle({ ...sent.link, unsure: true });
    }
    throw error;
  }
  settle({ status: 'used' });
  return answer;
}

/** Whether the page still holds the token of `sent`: its link is another object once it is unsure. */
function holds({ path, link }: NonNullable<typeof opened>): boolean {
  return (
    opened?.path === path &&
    opened.link.status === 'ready' &&
    link.status === 'ready' &&
    opened.link.token === link.token
  );
}

function tokenIn({ hash }: { hash: string }): string | null {
  return new URLSearchParams(hash.slice(1)).get('token');
}

/** Runs once per load, on every page, before the router reads the address. */
export function takeEmailedToken(): void {
  // Another link pasted into this tab changes the fragment only, which loads nothing. The event
  // says which address it was: the router can have written the old one back before it arrives.
  window.addEventListener('hashchange', ({ newURL }) => {
    if (tokenIn(new URL(newURL)) === null) return;
    // Until the load no click sends the first token, and nothing shows whose links the router would
    // load ahead: the address holds the new one.
    if (opened !== undefined) show({ path: opened.path, link: { status: 'replaced' } });
    // Only when it is needed: a new address that the router did not write goes into its copy.
    if (window.location.href !== newURL) {
      window.history.replaceState(window.history.state, '', newURL);
    }
    window.location.reload();
  });
  // Leaving the app takes no component away, and the browser can keep the page for its back button.
  window.addEventListener('pagehide', forgetLink);
  const token = tokenIn(window.location);
  if (token === null) return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', pathname + search);
  const path = PATHS.find((known) => known === pathname);
  if (path !== undefined) opened = { path, link: { status: 'ready', token, unsure: false } };
}
