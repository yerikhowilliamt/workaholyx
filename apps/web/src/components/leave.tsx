'use client';

import { useQueryClient } from '@tanstack/react-query';
import type { CurrentUser } from '@workaholyx/contracts';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { request } from '../lib/api/client';
import { explain } from '../lib/api/errors';
import { cacheKey } from '../lib/query/keys';
import { useChange } from '../lib/session/change';
import { ConfirmDialog } from './confirm-dialog';
import { Button } from './ui/button';

/** The end of a person's own membership, with the way out to `next` afterwards. */
export function Leave({
  user,
  kind,
  id,
  name,
  consequences,
  lastOwner,
  next,
}: {
  user: CurrentUser;
  kind: 'organization' | 'workspace';
  id: string;
  name: string;
  /** What follows, for the dialog. */
  consequences: string;
  /** Why the last owner cannot leave. */
  lastOwner: string;
  next: string;
}) {
  const cache = useQueryClient();
  const router = useRouter();
  const change = useChange(user);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const section = useRef<HTMLElement>(null);
  const forget = useRef<() => void>(undefined);
  useEffect(() => () => forget.current?.(), []);

  const leave = async () => {
    await change(() =>
      request('POST', `/${kind}s/${id}/leave`).catch(
        explain(
          { LAST_OWNER: lastOwner, NOT_FOUND: `You are no longer a member of this ${kind}.` },
          `We could not find out whether you left the ${kind}.`,
        ),
      ),
    );
    // What is not on the screen, such as the list the next page would show at first.
    cache.removeQueries({ type: 'inactive' });
    // The person has gone to another page and stays there. If it is one of what they left, the read
    // that follows every change closes it.
    if (section.current === null) return;
    const left = { queryKey: cacheKey({ user }, id) };
    // That same read would turn this page into a 404 on the way out.
    void cache.cancelQueries(left);
    // Only when this page is gone: it would read again what it misses.
    forget.current = () => {
      cache.removeQueries(left);
    };
    router.replace(next);
  };

  return (
    <section ref={section} aria-labelledby="leave" className="flex flex-col items-start gap-4">
      <h2 id="leave" className="text-title-lg">
        Leave this {kind}
      </h2>
      <Button
        variant="destructive"
        onClick={({ currentTarget }) => {
          setOpener(currentTarget);
        }}
      >
        Leave {kind}
      </Button>
      {opener !== null && (
        <ConfirmDialog
          title={`Leave ${name}?`}
          description={consequences}
          action={`Leave ${kind}`}
          opener={opener}
          run={leave}
          closed={() => {
            setOpener(null);
          }}
        />
      )}
    </section>
  );
}
