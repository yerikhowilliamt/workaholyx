// The history of a card in its panel: read only when it is asked for, then to its end, and shown
// newest first (FR-24). One read serves the list and the reason of the last revision.
'use client';

import { cardChangeTypeSchema, cardHistoryItemSchema } from '@workaholyx/contracts';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { useAction } from '../../lib/forms/use-form';
import { momentText } from '../../lib/deadline';
import { cacheKey } from '../../lib/query/keys';
import { useList } from '../../lib/query/use-list';
import { ReadFailure } from '../../lib/session/require-session';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { useBoard } from './board-context';
import { HistoryEntry } from './history-entry';

// A tab that is older than the server must not lose a whole page over one kind it does not know.
const changeSchema = cardHistoryItemSchema.extend({
  changeType: cardChangeTypeSchema.nullable().catch(null),
});

/**
 * The changes of one card. Nothing is read until `show()`, or while `needed` says that the reason
 * of a revision has to be shown. `items` is there only when every change has been read.
 */
export function useHistory(cardId: string, needed: boolean, refused: () => void) {
  const { user } = useBoard();
  const [asked, setAsked] = useState(false);
  const wanted = asked || needed;
  const { items, error, hasMore, more, again } = useList(
    cacheKey({ user }, cardId, 'changes'),
    `/cards/${cardId}/changes`,
    changeSchema,
    { enabled: wanted, refused },
  );
  const next = useAction(more);
  // The API gives the oldest first, so the newest come with the last page. Not while a page is being
  // read, as this render knows it: React can run the effect of an older render right after a read
  // has ended, and that one would read the whole list again.
  useEffect(() => {
    if (wanted && hasMore && error === null && !next.pending) void next.run();
  });
  const partial = items !== undefined && hasMore;
  return {
    asked,
    show: () => {
      setAsked(true);
    },
    items: items === undefined || hasMore ? undefined : [...items].reverse(),
    partial,
    error,
    again,
  };
}

type History = ReturnType<typeof useHistory>;

/** "Try again" leaves the page with the focus: when the failure is over, `target` takes it. */
export function useFocusAfterFailure(failed: boolean, target: RefObject<HTMLElement | null>) {
  const wasFailed = useRef(false);
  useEffect(() => {
    const isOver = wasFailed.current && !failed;
    wasFailed.current = failed;
    const lost: (Element | null | undefined)[] = [
      document.body,
      target.current?.closest('[role="dialog"]'),
    ];
    if (isOver && lost.includes(document.activeElement)) target.current?.focus();
  }, [failed, target]);
}

/** What stands under "Revision requested": the reason of the last request, never an older one. */
export function revisionOf({ items, error, again }: History) {
  const reason = items?.find(({ changeType }) => changeType === 'REVISION_REQUESTED')?.reason;
  return {
    failed: error !== null,
    reason:
      error !== null ? (
        <div className="flex flex-col items-start gap-2">
          <ReadFailure
            error={error}
            again={again}
            variant="secondary"
            text="The reason could not be read."
          />
        </div>
      ) : (
        reason && <p className="whitespace-pre-wrap wrap-anywhere">{reason}</p>
      ),
  };
}

export function History({ history }: { history: History }) {
  const { workspace, labels, now } = useBoard();
  const { asked, show, items, partial, error, again } = history;
  const heading = useRef<HTMLHeadingElement>(null);
  useFocusAfterFailure(error !== null, heading);
  return (
    <section className="flex flex-col gap-3">
      <h3
        ref={heading}
        tabIndex={-1}
        className="text-label font-semibold text-muted-foreground outline-none"
      >
        History
      </h3>
      {!asked ? (
        <Button
          variant="secondary"
          className="self-start"
          onClick={() => {
            // The button leaves with the focus.
            heading.current?.focus();
            show();
          }}
        >
          Show history
        </Button>
      ) : (
        <>
          {error !== null && (
            <ReadFailure
              error={error}
              again={again}
              variant="secondary"
              // What was read so far is the oldest, so it is not shown as if it were the whole.
              text={partial ? 'The older history could not be read.' : undefined}
            />
          )}
          {items === undefined ? (
            error === null && <Spinner aria-label="Loading" />
          ) : (
            <>
              <p className="text-label text-muted-foreground">
                Newest first ·{' '}
                {momentText(now.toISOString(), workspace.timezone, now).split(' ').at(-1)}
              </p>
              <ol aria-label="History" className="flex flex-col gap-4">
                {items.map((change) => (
                  <HistoryEntry
                    key={change.id}
                    change={change}
                    labels={labels}
                    timeZone={workspace.timezone}
                    now={now}
                  />
                ))}
              </ol>
            </>
          )}
        </>
      )}
    </section>
  );
}
