/** Whom a page is for. Everyone else is sent to the page that is theirs. */
export type Audience = 'signed-out' | 'unverified' | 'verified';

/**
 * The page of this site that `next` names, without its fragment, or `/`. The value comes from the
 * address bar, so anyone can write a link that holds it: only a path that stays on this site is
 * followed.
 */
export function returnPath(next: string | null, origin: string): string {
  if (next === null || !/^\/(?![/\\])/.test(next) || !URL.canParse(next, origin)) return '/';
  const url = new URL(next, origin);
  // The parsed path is checked, not only the text: the parser drops tabs and resolves dots, so
  // "/..//evil.example" becomes "//evil.example", which a browser reads as another site.
  if (url.origin !== origin || /^\/(\/|%2f|%5c)/i.test(url.pathname)) return '/';
  // A fragment can hold an emailed token, which must not reach an address the server sees.
  return url.pathname + url.search;
}

/**
 * Where a person goes who opens a page that is not for them; null when it is. After a sign-out the
 * person asked for, the page is not named: the next person at this computer would see its address.
 */
export function destination(
  status: Audience,
  audience: Audience,
  { origin, pathname, search }: Pick<Location, 'origin' | 'pathname' | 'search'>,
  signOutAsked = false,
): string | null {
  if (status === audience) return null;
  if (status === 'unverified') return '/check-email';
  if (status === 'verified') {
    if (audience === 'unverified') return '/';
    return returnPath(new URLSearchParams(search).get('next'), origin);
  }
  if (audience === 'unverified' || signOutAsked) return '/sign-in';
  return `/sign-in?next=${encodeURIComponent(pathname + search)}`;
}
