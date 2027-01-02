'use client';

import type { BoardCard as CardSummary } from '@workaholyx/contracts';
import { CircleDot, Ellipsis, Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { BoardCard } from '../../components/board/board-card';
import { Banners, Fields, Panel, Status } from '../../components/board/card-detail';
import { type Change, HistoryEntry } from '../../components/board/history-entry';
import { Icon } from '../../components/icon';
import { Alert, Chip } from '../../components/ui/alert';
import { Button, ButtonLink } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTrigger,
} from '../../components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Sheet } from '../../components/ui/sheet';
import { Spinner } from '../../components/ui/spinner';
import { Switch } from '../../components/ui/switch';
import { Textarea } from '../../components/ui/textarea';
import { Tooltip } from '../../components/ui/tooltip';
import { Wordmark } from '../../components/wordmark';
import { chooseTheme } from '../../lib/theme';

const VARIANTS = ['primary', 'secondary', 'ghost', 'destructive'] as const;
const SIZES = ['sm', 'md', 'lg'] as const;
const TONES = ['success', 'warning', 'danger', 'info', 'case'] as const;
const TYPE = [
  ['text-display-xl', 'Display extra large'],
  ['text-display-lg', 'Display large'],
  ['text-display-md', 'Display medium'],
  ['text-title-lg', 'Title large'],
  ['text-title-md', 'Title medium'],
  ['text-title-card', 'Card title'],
  ['text-title-sm', 'Title small'],
  ['text-body-lg', 'Body large'],
  ['text-body', 'Body'],
  ['text-label', 'Label'],
  ['text-caption', 'Caption 12:00'],
  ['text-overline uppercase', 'Overline'],
] as const;

// A fixed moment, 10:00 in the zone of the samples, so that their deadlines and countdowns stay.
const NOW_ISO = '2027-03-10T03:00:00.000Z';
const NOW = new Date(NOW_ISO);
const ZONE = 'Asia/Jakarta';
const IN_SIX_DAYS = '2027-03-16T08:00:00.000Z';
const TODAY_17 = '2027-03-10T10:00:00.000Z';
const YESTERDAY = '2027-03-09T10:00:00.000Z';

const ADA = { id: 'ada', name: 'Ada Lovelace' };
const GRACE = { id: 'grace', name: 'Grace Hopper' };

function sample(title: string, state: Partial<CardSummary> = {}): CardSummary {
  return {
    id: title,
    title,
    status: 'IN_PROGRESS',
    priority: 'NORMAL',
    dueAt: IN_SIX_DAYS,
    columnPosition: 0,
    revisionRequested: false,
    version: 1,
    contextRef: 'sample',
    createdAt: YESTERDAY,
    assignee: ADA,
    reviewer: null,
    heldRoles: [],
    openCase: null,
    outcome: null,
    deletion: null,
    ...state,
  };
}

function done(
  finality: NonNullable<CardSummary['outcome']>['finality'],
  finalAt: string,
): Partial<CardSummary> {
  return { status: 'DONE', outcome: { changeId: 'sample', finality, finalAt } };
}

const CARDS: CardSummary[] = [
  sample('Reconcile the supplier invoices', { priority: 'HIGH', reviewer: GRACE }),
  sample(
    `${'Intercompany'.repeat(8)} balances: agree them with every team that sends its numbers late, write down each difference and file the notes with the auditors before the review`,
  ),
  sample('Every state at once', {
    ...done('OPEN', IN_SIX_DAYS),
    openCase: { caseId: 'sample', origin: 'AUTOMATIC_CONFLICT' },
    heldRoles: ['REVIEWER', 'ASSIGNEE'],
    deletion: { state: 'PENDING', earliestDeletionAt: IN_SIX_DAYS },
    reviewer: GRACE,
  }),
  sample('Challenged by hand', {
    openCase: { caseId: 'sample', origin: 'MANUAL' },
    heldRoles: ['REVIEWER'],
    reviewer: GRACE,
  }),
  sample('Waiting for a new assignee', {
    heldRoles: ['ASSIGNEE'],
    deletion: { state: 'PENDING', earliestDeletionAt: IN_SIX_DAYS },
  }),
  sample('Goes away this afternoon', {
    ...done('OPEN', IN_SIX_DAYS),
    deletion: { state: 'PENDING', earliestDeletionAt: TODAY_17 },
  }),
  sample('Cleanup under way', {
    ...done('OPEN', TODAY_17),
    deletion: { state: 'PURGE_AUTHORIZED', earliestDeletionAt: IN_SIX_DAYS },
  }),
  sample('Past its deletion day', {
    deletion: { state: 'PENDING', earliestDeletionAt: YESTERDAY },
  }),
  sample('Held by a case', {
    openCase: { caseId: 'sample', origin: 'MANUAL' },
    deletion: { state: 'PENDING', earliestDeletionAt: YESTERDAY },
  }),
  sample('Challenged before its deletion day', {
    openCase: { caseId: 'sample', origin: 'MANUAL' },
    deletion: { state: 'PENDING', earliestDeletionAt: IN_SIX_DAYS },
  }),
  // A case holds only a deletion that is still pending.
  sample('Authorized beside a case', {
    openCase: { caseId: 'sample', origin: 'MANUAL' },
    deletion: { state: 'PURGE_AUTHORIZED', earliestDeletionAt: YESTERDAY },
  }),
  sample('Under dispute', {
    ...done('UNDER_CASE', IN_SIX_DAYS),
    openCase: { caseId: 'sample', origin: 'MANUAL' },
  }),
  sample('Window just closed', done('OPEN', NOW.toISOString())),
  // A settled outcome keeps no countdown, whatever its window says.
  sample('Replaced by a later change', done('SUPERSEDED', IN_SIX_DAYS)),
  sample('Closed last month', { ...done('FINAL', YESTERDAY), dueAt: YESTERDAY }),
  sample('Send the payroll file', { dueAt: '2027-03-11T03:00:00.000Z' }),
  sample('Answer the bank', { priority: 'LOW', dueAt: YESTERDAY, revisionRequested: true }),
  sample('Order new chairs', { status: 'CANCELLED', dueAt: YESTERDAY }),
];

/** One card for each state of the panel that cannot stand beside the others. */
const PANEL = {
  ...sample('Every state of one card', {
    ...done('OPEN', IN_SIX_DAYS),
    revisionRequested: true,
    openCase: { caseId: 'sample', origin: 'AUTOMATIC_CONFLICT' },
    heldRoles: ['REVIEWER', 'ASSIGNEE'],
    deletion: { state: 'PENDING', earliestDeletionAt: YESTERDAY },
    reviewer: GRACE,
  }),
  description: 'Check every line against the bank.\n\nSend what differs to the auditors.',
  effectiveCompletedAt: YESTERDAY,
};
const PANEL_STATES: CardSummary[] = [
  sample('Review', { openCase: { caseId: 'sample', origin: 'MANUAL' } }),
  sample('Deleting', { deletion: { state: 'PENDING', earliestDeletionAt: IN_SIX_DAYS } }),
  sample('Being deleted', { deletion: { state: 'PURGE_AUTHORIZED', earliestDeletionAt: NOW_ISO } }),
];

const REVISION = {
  failed: false,
  reason: <p className="whitespace-pre-wrap">The total of March does not match the bank.</p>,
};
const LABELS = {
  TO_DO: 'To Do',
  IN_PROGRESS: 'In Progress',
  AWAITING_REVIEW: 'Awaiting Review',
  IN_REVIEW: 'In Review',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};
function change(id: string, more: Partial<Change>): Change {
  return {
    id,
    sequence: 1,
    changeType: 'CREATED',
    actor: ADA,
    fromStatus: null,
    toStatus: null,
    workSummary: null,
    reason: null,
    fields: [],
    assignments: [],
    comment: null,
    attachment: null,
    persistedAt: YESTERDAY,
    disputeClosesAt: null,
    finality: 'OPEN',
    ...more,
  };
}
const CHANGES: Change[] = [
  change('submitted', {
    changeType: 'SUBMITTED',
    fromStatus: 'IN_PROGRESS',
    toStatus: 'AWAITING_REVIEW',
    workSummary: 'Every line is matched.\nTwo differ by a rounding.',
    disputeClosesAt: IN_SIX_DAYS,
  }),
  change('edited', {
    changeType: 'METADATA_EDITED',
    actor: GRACE,
    fields: [
      { field: 'DESCRIPTION', before: null, after: 'Check every line. '.repeat(20) },
      { field: 'DUE_AT', before: null, after: TODAY_17 },
    ],
  }),
  change('replaced', {
    changeType: 'ASSIGNMENT_REPLACED',
    actor: GRACE,
    assignments: [{ role: 'ASSIGNEE', previous: GRACE, next: ADA, reason: 'MEMBER_LEFT' }],
  }),
];

function PanelSample() {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const shown = { statusName: 'Done', timeZone: ZONE, now: NOW };
  return (
    <>
      <Button
        ref={opener}
        variant="secondary"
        onClick={() => {
          setOpen(true);
        }}
      >
        Open card panel
      </Button>
      <Sheet
        open={open}
        close={() => {
          setOpen(false);
        }}
        closed={() => opener.current?.focus()}
        closeLabel="Close card"
      >
        <Panel title={PANEL.title} top={<Status card={PANEL} name={shown.statusName} />}>
          <Fields card={PANEL} {...shown} revision={REVISION} />
          {PANEL_STATES.map((card) => (
            <Banners key={card.id} card={card} {...shown} />
          ))}
          <ol aria-label="History" className="flex flex-col gap-4">
            {CHANGES.map((change) => (
              <HistoryEntry key={change.id} change={change} {...shown} labels={LABELS} />
            ))}
          </ol>
        </Panel>
      </Sheet>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-title-lg">{title}</h2>
      {children}
    </section>
  );
}

export function Showcase({ fail }: { fail: boolean }) {
  const [sent, setSent] = useState(0);
  if (fail) throw new Error('The design page was asked to fail.');
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-8 px-gutter py-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-3">
          <Wordmark />
          <span className="text-muted-foreground">Design system</span>
        </h1>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              chooseTheme('dark');
            }}
          >
            Dark
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              chooseTheme('light');
            }}
          >
            Light
          </Button>
        </div>
      </header>

      <Section title="Type">
        {TYPE.map(([style, text]) => (
          <p key={style} className={style}>
            {text}
          </p>
        ))}
      </Section>

      <Section title="Buttons">
        {VARIANTS.map((variant) => (
          <div key={variant} className="flex flex-wrap items-center gap-2">
            {SIZES.map((size) => (
              <Button key={size} variant={variant} size={size}>
                {variant} {size}
              </Button>
            ))}
            <Button variant={variant} disabled>
              {variant} disabled
            </Button>
            <Button variant={variant} loading icon={<Icon icon={Plus} />}>
              {variant} loading
            </Button>
          </div>
        ))}
        <div className="flex items-center gap-2">
          {/* Turns to loading once sent, keeps its width and sends nothing twice. */}
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setSent((count) => count + 1);
            }}
          >
            <Button type="submit" variant="secondary" loading={sent > 0}>
              Save without icon
            </Button>
            <span className="text-caption text-muted-foreground">Sent: {sent}</span>
          </form>
          <Tooltip label="Delete">
            <Button variant="ghost" size="icon" aria-label="Delete">
              <Icon icon={Trash2} />
            </Button>
          </Tooltip>
          <Spinner aria-label="Loading" />
        </div>
        <ButtonLink href="/design-system" className="self-start">
          A link that starts something
        </ButtonLink>
      </Section>

      <Section title="Inputs">
        <Field label="Name" hint="As your colleagues know you.">
          {(control) => <Input {...control} placeholder="Ada Lovelace" />}
        </Field>
        <Field label="Email" error="Enter an email address.">
          {(control) => <Input {...control} type="email" defaultValue="ada" />}
        </Field>
        <Field label="Workspace">
          {(control) => <Input {...control} disabled defaultValue="Accounting" />}
        </Field>
        <Field label="Description" hint="What the team works on.">
          {(control) => <Textarea {...control} placeholder="Month-end closing" />}
        </Field>
        <Field label="Reason" error="Enter a reason.">
          {(control) => <Textarea {...control} />}
        </Field>
        <Field label="Notes">
          {(control) => <Textarea {...control} disabled defaultValue="Closed" />}
        </Field>
        <Field label="Role">
          {(control) => (
            <Select {...control} defaultValue="MEMBER">
              <option value="MEMBER">Member</option>
              <option value="OWNER">Owner</option>
            </Select>
          )}
        </Field>
        <Field label="Required review" hint="Saved at once.">
          {(control) => <Switch {...control} />}
        </Field>
        <Field label="Required review, on">
          {(control) => <Switch {...control} defaultChecked />}
        </Field>
        <Field label="Required review, locked" hint="A card has been created.">
          {(control) => <Switch {...control} defaultChecked disabled />}
        </Field>
      </Section>

      <Section title="Card">
        <Card>
          <h3 className="text-title-card">Close the October books</h3>
          <p className="text-caption text-muted-foreground">Due 12 Oct 2026, 17:00 WIB</p>
        </Card>
      </Section>

      <Section title="Cards">
        <div className="grid items-start gap-3 sm:grid-cols-2">
          {CARDS.map((card) => (
            <BoardCard
              key={card.id}
              card={card}
              timeZone={ZONE}
              now={NOW}
              selected={card.title === 'Send the payroll file'}
            />
          ))}
        </div>
      </Section>

      <Section title="Banners">
        {TONES.map((tone) => (
          <Alert key={tone} tone={tone}>
            This is the {tone} banner.
          </Alert>
        ))}
        <Alert
          tone="warning"
          banner
          action={
            <Button variant="ghost" size="sm">
              Reload
            </Button>
          }
        >
          A full-width banner with an action.
        </Alert>
      </Section>

      <Section title="Chips">
        <div className="flex flex-wrap gap-2">
          {TONES.map((tone) => (
            <Chip key={tone} tone={tone} icon={CircleDot}>
              {tone} chip
            </Chip>
          ))}
        </div>
      </Section>

      <Section title="Menu, dialog, toasts">
        <div className="flex flex-wrap gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="secondary" icon={<Icon icon={Ellipsis} />}>
                Open menu
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Card</DropdownMenuLabel>
              <DropdownMenuItem>Rename</DropdownMenuItem>
              <DropdownMenuItem disabled>Move</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup value="high" aria-label="Priority">
                <DropdownMenuRadioItem value="high">High</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="low">Low</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive>Delete</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Dialog>
            <DialogTrigger asChild>
              <Button variant="secondary">Open dialog</Button>
            </DialogTrigger>
            <DialogContent title="Rename board" description="Everyone on the board sees the name.">
              <Field label="Board name">{(control) => <Input {...control} />}</Field>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="ghost">Cancel</Button>
                </DialogClose>
                <Button>Save</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <Dialog>
            <DialogTrigger asChild>
              <Button variant="secondary">Open long dialog</Button>
            </DialogTrigger>
            <DialogContent title="What everyone on the board can see">
              {Array.from({ length: 30 }, (_, index) => (
                <p key={index}>Everyone on the board sees its name, its cards and their history.</p>
              ))}
            </DialogContent>
          </Dialog>

          <PanelSample />

          <Button variant="secondary" onClick={() => toast.success('Invitation accepted')}>
            Success toast
          </Button>
          <Button variant="secondary" onClick={() => toast.error('The change was not saved')}>
            Error toast
          </Button>
          <Button
            variant="secondary"
            onClick={() =>
              toast.info('Order was updated by someone else', {
                description: 'Showing the current order.',
              })
            }
          >
            Info toast
          </Button>
          <Button variant="secondary" onClick={() => toast.warning('You are offline')}>
            Warning toast
          </Button>
        </div>
      </Section>
    </main>
  );
}
