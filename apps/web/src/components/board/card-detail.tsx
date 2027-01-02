// One card in the panel beside its board: every field and state of it, read only.
'use client';

import { useQueryClient } from '@tanstack/react-query';
import { type CardDetail as Card, cardDetailSchema, idParamSchema } from '@workaholyx/contracts';
import { CornerUpLeft } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, type RefObject, useEffect, useRef } from 'react';
import { boardHref, boardKey } from '../../app/(app)/workspaces/board-list';
import { momentText } from '../../lib/deadline';
import { cacheKey } from '../../lib/query/keys';
import { ReadFailure } from '../../lib/session/require-session';
import { Avatar } from '../avatar';
import { Icon } from '../icon';
import { useScopeRead } from '../scope';
import { Alert } from '../ui/alert';
import { SheetTitle } from '../ui/sheet';
import { Spinner } from '../ui/spinner';
import { Deadline } from './board-card';
import { useBoard } from './board-context';
import { History, Reason, takeLostFocus, useFocusAfterFailure, useHistory } from './card-history';
import { STATUS_ICONS } from './columns';
import { PRIORITIES } from './history-entry';
import { PriorityGlyph } from './priority-glyph';
import { type CardState, cardStates } from './state-indicator';

/** What a state means for the person, under its name. */
const EXPLAINED: Record<Exclude<CardState['kind'], 'hold' | 'not-final'>, string> = {
  conflict:
    'Two changes contradict each other. Nobody can change this card until a workspace owner decides.',
  review: 'A workspace owner is deciding a dispute. Nobody can change this card until then.',
  deleting: 'This card is waiting to be deleted. It can no longer be changed.',
  'deletion-hold': 'This card cannot be deleted until a workspace owner decides the open dispute.',
  'being-deleted': 'This card is being deleted. It can no longer be changed.',
};

interface Props {
  /** As the address has it, so it can be anything. */
  readonly cardId: string;
  readonly close: () => void;
}

export function CardDetail({ cardId, close }: Props) {
  // Also keeps an address such as `..%2Fme` out of the API's paths.
  return idParamSchema.safeParse(cardId).success ? (
    <ReadCard cardId={cardId} close={close} />
  ) : (
    <Panel title="Card not found">
      <Gone close={close} />
    </Panel>
  );
}

function ReadCard({ cardId, close }: Props) {
  const { user, board, workspace, columns, now } = useBoard();
  const {
    data: card,
    refusal,
    error,
    isFetchedAfterMount,
    again,
  } = useScopeRead(cacheKey({ user }, cardId, 'card'), `/cards/${cardId}`, cardDetailSchema);
  // A card of another board reads the same as one that is not there.
  const isGone = refusal !== undefined || (card !== undefined && card.boardId !== board.id);
  const cache = useQueryClient();
  // What the board shows of it may be old, or the person's access may have ended.
  useEffect(() => {
    if (isGone) void cache.invalidateQueries({ queryKey: boardKey(user, board.id), exact: true });
  }, [isGone, cache, user, board.id]);
  const history = useHistory(
    cardId,
    !isGone && card?.revisionRequested === true,
    // What may not be read any more: the card says what is there now.
    () =>
      void cache.invalidateQueries({ queryKey: cacheKey({ user }, cardId, 'card'), exact: true }),
  );
  // "Revision requested" with its reason: where "Try again" under it leaves the focus.
  const row = useRef<HTMLDivElement>(null);
  // Until the answer is there, the card as the board shows it names the panel.
  const known = columns.flatMap((column) => column.cards).find(({ id }) => id === cardId);

  if (isGone) {
    return (
      <Panel title="Card not found" gone>
        <Gone close={close} />
      </Panel>
    );
  }
  const failed = error !== null && isFetchedAfterMount;
  // The column the card is in, by the name its workspace gave it.
  const statusName = columns.find(({ status }) => status === card?.status)?.label ?? '';
  return (
    <Panel
      title={card?.title ?? known?.title}
      top={card !== undefined && <Status card={card} name={statusName} />}
      failed={error !== null}
    >
      {card === undefined ? (
        failed ? (
          <ReadFailure error={error} again={again} />
        ) : (
          <Spinner aria-label="Loading" />
        )
      ) : (
        <>
          {error !== null && <ReadFailure error={error} again={again} variant="secondary" />}
          <Fields
            card={card}
            statusName={statusName}
            timeZone={workspace.timezone}
            now={now}
            revision={{ reason: <Reason history={history} row={row} />, row }}
          />
          <History history={history} />
        </>
      )}
    </Panel>
  );
}

/**
 * The head and the scrolling body of the panel. The title is one element through every state of the
 * read: it takes the focus when the card is opened, and keeps it.
 */
export function Panel({
  title,
  top,
  failed = false,
  gone = false,
  children,
}: {
  title: string | undefined;
  top?: ReactNode;
  failed?: boolean;
  gone?: boolean;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  useFocusAfterFailure(failed, heading);
  // What held the focus can have left with the card. A focus on the board stays where it is.
  useEffect(() => {
    if (gone) takeLostFocus(heading.current);
  }, [gone]);
  return (
    <>
      {/* As high as the close button, which stands over its end. */}
      <div className="flex min-h-11 shrink-0 items-center gap-2 pr-16 pl-6 max-md:pl-5">{top}</div>
      {/* Always, whatever it holds when it opens: a "Try again" that is there can leave. */}
      <div
        tabIndex={0}
        className="flex min-h-0 flex-col gap-4.5 overflow-y-auto px-6 pt-3 pb-6 max-md:px-5"
      >
        <SheetTitle
          ref={heading}
          tabIndex={-1}
          className="shrink-0 text-title-lg wrap-anywhere outline-none"
        >
          {title ?? <span className="sr-only">Card</span>}
        </SheetTitle>
        {children}
      </div>
    </>
  );
}

function Gone({ close }: { close: () => void }) {
  const { board } = useBoard();
  return (
    <>
      <p className="text-body-lg text-muted-foreground">
        This card is not on this board, or you cannot open it.
      </p>
      <Link
        href={boardHref(board.id)}
        onNavigate={(event) => {
          event.preventDefault();
          close();
        }}
        className="inline-flex min-h-11 items-center self-start underline"
      >
        Back to the board
      </Link>
    </>
  );
}

export function Status({ card, name }: { card: Pick<Card, 'status' | 'outcome'>; name: string }) {
  const finality = card.outcome?.finality;
  return (
    <>
      <span className="flex min-w-0 items-center gap-1.5 rounded-full bg-foreground/5 px-2.5 py-1 text-caption font-semibold text-muted-foreground">
        <Icon icon={STATUS_ICONS[card.status]} size={12} className="shrink-0" />
        <span className="truncate">{name}</span>
      </span>
      {/* Decided by an owner is as final as a window that has closed (design.md 5.1). */}
      {(finality === 'FINAL' || finality === 'RESOLVED' || finality === 'NOT_APPLICABLE') && (
        <span className="text-label text-muted-foreground">Final</span>
      )}
    </>
  );
}

type BannerCard = Pick<
  Card,
  'openCase' | 'heldRoles' | 'deletion' | 'outcome' | 'assignee' | 'reviewer' | 'revisionRequested'
>;

interface Shown {
  readonly statusName: string;
  readonly timeZone: string;
  readonly now: Date;
  /** What is known about the last request for a revision. It is read outside: nothing here reads. */
  readonly revision?: {
    readonly reason: ReactNode;
    readonly row?: RefObject<HTMLDivElement | null>;
  };
}

/** Every state of the card with what it means, the most important first (design.md §5.1). */
export function Banners({
  card,
  statusName,
  timeZone,
  now,
  revision,
}: Shown & { card: BannerCard }) {
  return (
    <>
      {cardStates(card, timeZone, now).map((state) => {
        const [first, second] = bannerText(card, state, statusName);
        return (
          <Alert key={state.kind} tone={state.tone} icon={state.icon}>
            <p className="font-semibold">{first}</p>
            <p>{second}</p>
          </Alert>
        );
      })}
      {card.revisionRequested && (
        <div
          ref={revision?.row}
          tabIndex={-1}
          className="flex gap-3 rounded-sm bg-foreground/5 px-3 py-2 outline-none"
        >
          <Icon icon={CornerUpLeft} className="mt-1 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p>Revision requested</p>
            {revision?.reason}
          </div>
        </div>
      )}
    </>
  );
}

export function Fields({
  card,
  statusName,
  timeZone,
  now,
  revision,
}: Shown & {
  card: BannerCard &
    Pick<Card, 'status' | 'priority' | 'dueAt' | 'effectiveCompletedAt' | 'description'>;
}) {
  const { dueAt, effectiveCompletedAt: completedAt, description } = card;
  return (
    <>
      <Banners
        card={card}
        statusName={statusName}
        timeZone={timeZone}
        now={now}
        {...(revision !== undefined && { revision })}
      />
      <dl className="flex flex-col gap-0.5">
        <Row name="Assignee">
          <Avatar name={card.assignee.name} small />
          <span className="min-w-0 wrap-anywhere">{card.assignee.name}</span>
        </Row>
        {card.reviewer !== null && (
          <Row name="Reviewer">
            <Avatar name={card.reviewer.name} small />
            <span className="min-w-0 wrap-anywhere">{card.reviewer.name}</span>
          </Row>
        )}
        <Row name="Due">
          {dueAt === null ? (
            <span className="text-tertiary">No due date</span>
          ) : (
            <Deadline card={card} dueAt={dueAt} timeZone={timeZone} now={now} />
          )}
        </Row>
        {completedAt !== null && (
          <Row name="Completed">
            <span>
              {momentText(completedAt, timeZone, now)}
              {dueAt !== null && Date.parse(completedAt) > Date.parse(dueAt) && ' · Completed late'}
            </span>
          </Row>
        )}
        <Row name="Priority">
          {/* The word beside it says the same. */}
          <span aria-hidden="true" className="flex">
            <PriorityGlyph priority={card.priority} />
          </span>
          {PRIORITIES[card.priority]}
        </Row>
      </dl>
      <section className="flex flex-col gap-2">
        <h3 className="text-label font-semibold text-muted-foreground">Description</h3>
        {description === null ? (
          <p className="text-tertiary">No description</p>
        ) : (
          <p className="whitespace-pre-wrap wrap-anywhere">{description}</p>
        )}
      </section>
    </>
  );
}

/** What the banner of a state says: its name, and what it means for the person. */
function bannerText(card: BannerCard, state: CardState, status: string): [string, string] {
  if (state.kind === 'hold') return holdText(card, status);
  if (state.kind === 'not-final') {
    return [`${state.text}.`, 'Until then this outcome can still be disputed.'];
  }
  return [state.text, EXPLAINED[state.kind]];
}

function holdText({ heldRoles, assignee, reviewer }: BannerCard, status: string): [string, string] {
  const held = [
    heldRoles.includes('ASSIGNEE') && { ...assignee, role: 'a new assignee' },
    heldRoles.includes('REVIEWER') && reviewer !== null && { ...reviewer, role: 'a new reviewer' },
  ].filter((one) => one !== false);
  // One person in both roles is named once. By ID: two people can have one name.
  const people = new Map(held.map(({ id, name }) => [id, name]));
  return [
    `On hold. ${[...people.values()].join(' and ')} can no longer work on this card.`,
    `No step is possible until a workspace owner chooses ${held.map(({ role }) => role).join(' and ')}. The status stays ${status}.`,
  ];
}

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center gap-3">
      <dt className="w-1/4 shrink-0 text-label text-muted-foreground">{name}</dt>
      <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-2 tabular-nums">{children}</dd>
    </div>
  );
}
