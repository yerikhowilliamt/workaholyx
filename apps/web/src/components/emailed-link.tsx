'use client';

import { emailedTokenSchema } from '@workaholyx/contracts';
import { type ReactNode, useEffect, useSyncExternalStore } from 'react';
import { type EmailedLinkPath, forgetLink, linkOf, subscribeToLink } from '../lib/emailed-token';
import { PageHeading } from './page-heading';
import { Alert } from './ui/alert';
import { Card } from './ui/card';
import { Spinner } from './ui/spinner';

/**
 * The page an emailed link opens, for anyone, signed in or not:
 *
 *   <EmailedLink path="/verify-email" title="…" used={{ title: '…', content: … }} invalid={…}
 *     unsure={…}>
 *     {(token) => <Verify token={token} />}
 *   </EmailedLink>
 *
 * The children send the token through `spendLink`, and only when the person asks for it: a mail
 * scanner opens links too. The server knows no token and renders the loading state, so a form in
 * the children is never sent by the browser itself before React runs.
 */
export function EmailedLink({
  path,
  title,
  used,
  invalid,
  unsure,
  children,
}: {
  path: EmailedLinkPath;
  title: string;
  used: { title: string; content: ReactNode };
  /** One text for a used, an expired, a malformed and a missing token, and the way to a new one. */
  invalid: ReactNode;
  /** Shown above the children when an earlier request was cut off and may have used the link. */
  unsure: ReactNode;
  children: (token: string) => ReactNode;
}) {
  const link = useSyncExternalStore(
    subscribeToLink,
    () => linkOf(path),
    () => null,
  );
  useEffect(
    () => () => {
      // Not when the page is only built again for another account, or by React's development mode.
      if (window.location.pathname !== path) forgetLink();
    },
    [path],
  );

  let shown = { title: 'This link does not work', content: invalid };
  if (link === null || link.status === 'replaced') {
    shown = { title, content: <Spinner aria-label="Loading" /> };
  } else if (link.status === 'used') shown = used;
  else if (link.status === 'ready' && emailedTokenSchema.safeParse(link.token).success) {
    shown = {
      title,
      content: (
        <>
          {link.unsure && <Alert tone="warning">{unsure}</Alert>}
          {children(link.token)}
        </>
      ),
    };
  }
  return (
    <>
      {/* A new heading takes the focus, which was on a button that is gone. */}
      <PageHeading key={shown.title} className="text-display-xl">
        {shown.title}
      </PageHeading>
      <Card>{shown.content}</Card>
    </>
  );
}
