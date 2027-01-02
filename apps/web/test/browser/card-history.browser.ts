// The history of a card in its panel: when it is read, what each change says, and what is said while
// it is not whole. The changes are written straight into the test database; where an answer is
// stood in for, the test says so.
import { expect, type Locator, type Page, test } from '@playwright/test';
import { cardChangeTypeSchema } from '@workaholyx/contracts';
import { expectAccessible, settled } from './accessible';
import { clientAddress } from './accounts';
import { askRevision, boardWithPeople, card, cardHistory, column, insertedCard } from './boards';
import { expectFingerSize } from './finger-size';
import {
  button,
  comeBack,
  comeBackAndRead,
  holdAnswer,
  openAs,
  received,
  refuse,
  setStatusName,
  setWorkspace,
} from './organizations';

// Far from the workspace's zone, so that a time written in the browser's zone is seen.
test.use({ timezoneId: 'America/New_York' });

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const TITLE = 'Match the invoices';
const panel = (page: Page) => page.getByRole('dialog');
const names = (page: Page) => panel(page).locator('dt');
const historyHeading = (page: Page) =>
  panel(page).getByRole('heading', { name: 'History', exact: true });
const list = (page: Page) => panel(page).getByRole('list', { name: 'History' });
const entries = (page: Page) => list(page).getByRole('listitem');
const lines = (entry: Locator) => entry.locator('p');
/** "Revision requested" with what stands under it. */
const revision = (page: Page) =>
  panel(page).getByText('Revision requested', { exact: true }).locator('../..');
const historyUrl = (cardId: string) => `**/api/cards/${cardId}/changes*`;
const laterPages = (cardId: string) => `**/api/cards/${cardId}/changes?cursor=*`;

const DAY = 24 * 60 * 60 * 1000;
const fromNow = (days: number) => new Date(Date.now() + days * DAY);
const AT = new Date('2026-01-11T09:10:00.000Z');
const AT_TEXT = '11 Jan 2026, 16:10';

/** The board with one card of Carl's, and the card's address. */
async function oneCard({ reviewRequired = true } = {}) {
  const team = await boardWithPeople({ reviewRequired });
  const id = await insertedCard(team.board, team.colleague, { title: TITLE });
  return { ...team, id, cardAddress: `${team.address}/cards/${id}` };
}

async function showHistory(page: Page): Promise<void> {
  await button(page, 'Show history').click();
}

/** Stands in for the history: one page with `changes`, each laid over the card's real one. */
async function standIn(page: Page, cardId: string, changes: object[]): Promise<void> {
  await page.route(historyUrl(cardId), async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: object[] };
    const data = changes.map((change, index) => ({
      ...body.data[0],
      id: `01900000-0000-7000-8000-${String(index).padStart(12, '0')}`,
      sequence: index + 1,
      ...change,
    }));
    await route.fulfill({ response, json: { ...body, data } });
  });
}

test('reads the history only when it is opened', async ({ page }) => {
  const { owner, address, id } = await oneCard();
  await openAs(page, owner, address);
  // As the page sends them: one that the API has not answered yet counts too.
  const reads: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith(`/cards/${id}/changes`)) reads.push(request.url());
  });
  await card(page, TITLE).getByRole('link').click();
  await expect(names(page).first()).toBeVisible();
  expect(reads).toEqual([]);
  await expect(list(page)).toHaveCount(0);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(1);
  expect(reads).toHaveLength(1);
  // The button is gone, and the focus is where it was.
  await expect(historyHeading(page)).toBeFocused();
  await expect(button(page, 'Show history')).toHaveCount(0);
});

test('says who did what, and when', async ({ page }) => {
  const { owner, workspace, id, cardAddress } = await oneCard();
  for (const [status, name] of [
    ['TO_DO', 'Backlog'],
    ['IN_PROGRESS', 'Doing'],
    ['AWAITING_REVIEW', 'Waiting'],
    ['IN_REVIEW', 'Checking'],
    ['DONE', 'Finished'],
  ] as const) {
    await setStatusName(workspace, status, name);
  }
  await cardHistory(id, owner, [
    { type: 'STARTED', from: 'TO_DO', to: 'IN_PROGRESS', at: AT },
    { type: 'SUBMITTED', from: 'IN_PROGRESS', to: 'AWAITING_REVIEW', summary: 'Ready.', at: AT },
    { type: 'REVIEW_STARTED', from: 'AWAITING_REVIEW', to: 'IN_REVIEW', at: AT },
    { type: 'REVISION_REQUESTED', from: 'IN_REVIEW', to: 'IN_PROGRESS', reason: 'No.', at: AT },
    { type: 'COMPLETED', from: 'IN_PROGRESS', to: 'DONE', summary: 'All matched.', at: AT },
    { type: 'APPROVED', from: 'IN_REVIEW', to: 'DONE', at: AT },
  ]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(panel(page).getByText('Newest first · GMT+7')).toBeVisible();
  await expect(entries(page)).toHaveCount(7);
  const expected = [
    ['Olivia Owner approved the work', `${AT_TEXT} · Checking → Finished`],
    ['Olivia Owner completed the work', `${AT_TEXT} · Doing → Finished`, 'All matched.'],
    ['Olivia Owner requested a revision', `${AT_TEXT} · Checking → Doing`, 'No.'],
    ['Olivia Owner began the review', `${AT_TEXT} · Waiting → Checking`],
    ['Olivia Owner submitted for review', `${AT_TEXT} · Doing → Waiting`, 'Ready.'],
    ['Olivia Owner started the work', `${AT_TEXT} · Backlog → Doing`],
  ];
  for (const [index, texts] of expected.entries()) {
    await expect(lines(entries(page).nth(index))).toHaveText(texts);
  }
  await expect(lines(entries(page).nth(6)).first()).toHaveText('Carl Colleague created the card');
});

test('names a status whose column is gone', async ({ page }) => {
  const { owner, workspace, id, cardAddress } = await oneCard({ reviewRequired: false });
  await setStatusName(workspace, 'AWAITING_REVIEW', 'Waiting');
  await setStatusName(workspace, 'IN_REVIEW', 'Checking');
  await setStatusName(workspace, 'CANCELLED', 'Dropped');
  await cardHistory(id, owner, [
    { type: 'SUBMITTED', from: 'IN_PROGRESS', to: 'AWAITING_REVIEW', summary: 'Ready.', at: AT },
    { type: 'REVIEW_STARTED', from: 'AWAITING_REVIEW', to: 'IN_REVIEW', at: AT },
    { type: 'CANCELLED', from: 'IN_REVIEW', to: 'CANCELLED', reason: 'Not needed.', at: AT },
  ]);
  await openAs(page, owner, cardAddress);
  await expect(column(page, 'To Do')).toBeAttached();
  await expect(column(page, 'Waiting')).toHaveCount(0);
  await showHistory(page);
  await expect(lines(entries(page).nth(0))).toHaveText([
    'Olivia Owner cancelled the card',
    `${AT_TEXT} · Checking → Dropped`,
    'Not needed.',
  ]);
  await expect(lines(entries(page).nth(1)).nth(1)).toHaveText(`${AT_TEXT} · Waiting → Checking`);
  await expect(lines(entries(page).nth(2)).nth(1)).toHaveText(`${AT_TEXT} · In Progress → Waiting`);
});

test('keeps every summary and reason', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  const first = 'First line\nSecond <b>line</b>\n<script>document.title = "ran"</script>';
  const reason = 'Again, please:\nthe totals';
  await cardHistory(id, owner, [
    { type: 'SUBMITTED', summary: first },
    { type: 'REVISION_REQUESTED', reason },
    { type: 'SUBMITTED', summary: 'The totals\nare right.' },
    { type: 'APPROVED' },
  ]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(5);
  // Not `toHaveText()`, which takes a line break for a space.
  const words = (index: number) => lines(entries(page).nth(index)).nth(2).innerText();
  expect(await words(1)).toBe('The totals\nare right.');
  expect(await words(2)).toBe(reason);
  expect(await words(3)).toBe(first);
  await expect(panel(page).locator('b, script')).toHaveCount(0);
  await expect(page).toHaveTitle('Board · Workaholyx');
});

test('shows a change before and after', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  const long = Array.from({ length: 12 }, (_, n) => `Line ${String(n + 1)}`).join('\n');
  await cardHistory(id, owner, [
    {
      type: 'METADATA_EDITED',
      at: AT,
      fields: [
        ['TITLE', 'Invoices', TITLE],
        ['DESCRIPTION', null, long],
        ['DUE_AT', null, '2026-03-12T10:00:00.000Z'],
        ['PRIORITY', 'NORMAL', 'HIGH'],
      ],
    },
    { type: 'METADATA_EDITED', at: AT, fields: [['DESCRIPTION', long, 'Short.']] },
    { type: 'METADATA_EDITED', at: AT, fields: [['DESCRIPTION', 'Short.', null]] },
  ]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(4);
  await expect(lines(entries(page).nth(2))).toHaveText([
    'Olivia Owner changed the title, the description, the due date and the priority',
    AT_TEXT,
    `Invoices → ${TITLE}`,
    'Before',
    'none',
    'After',
    /^Line 1/,
    'none → 12 Mar 2026, 17:00 GMT+7',
    'Normal → High',
  ]);
  await expect(lines(entries(page).nth(0))).toHaveText([
    'Olivia Owner changed the description',
    AT_TEXT,
    'Before',
    'Short.',
    'After',
    'none',
  ]);
  await expect(entries(page).nth(0).getByRole('button')).toHaveCount(0);

  const text = lines(entries(page).nth(2)).nth(6);
  const isCut = () => text.evaluate((element) => element.scrollHeight > element.clientHeight);
  expect(await isCut()).toBe(true);
  // One for each of the two entries that hold the long text.
  await expect(panel(page).getByRole('button', { name: 'Show all' })).toHaveCount(2);
  await entries(page).nth(2).getByRole('button', { name: 'Show all' }).click();
  expect(await isCut()).toBe(false);
  expect(await text.innerText()).toBe(long);
  await expect(entries(page).nth(2).getByRole('button')).toHaveCount(0);
  await expect(text.locator('..')).toBeFocused();
});

test('says who was replaced, and why', async ({ page }) => {
  const { owner, colleague, id, cardAddress } = await oneCard();
  const fromCarl = { previous: colleague, next: owner };
  await cardHistory(id, owner, [
    {
      type: 'ASSIGNMENT_REPLACED',
      replaced: [{ role: 'ASSIGNEE', ...fromCarl, why: 'MEMBER_LEFT' }],
    },
    {
      type: 'ASSIGNMENT_REPLACED',
      replaced: [{ role: 'ASSIGNEE', ...fromCarl, why: 'MEMBER_REMOVED' }],
    },
    {
      type: 'ASSIGNMENT_REPLACED',
      replaced: [
        { role: 'ASSIGNEE', ...fromCarl, why: 'MEMBER_DEACTIVATED' },
        { role: 'REVIEWER', ...fromCarl, why: 'REVIEWER_ELIGIBILITY_REVOKED' },
      ],
    },
  ]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(4);
  const replaced = (role: string) => `replaced the ${role}: Carl Colleague → Olivia Owner.`;
  await expect(lines(entries(page).nth(0))).toHaveText([
    `Olivia Owner ${replaced('assignee')} Carl Colleague was deactivated.`,
    `${replaced('reviewer')} Carl Colleague may no longer review.`,
    /\d{2}:\d{2}$/,
    /^Final on /,
  ]);
  await expect(lines(entries(page).nth(1)).first()).toHaveText(
    `Olivia Owner ${replaced('assignee')} Carl Colleague was removed from the workspace.`,
  );
  await expect(lines(entries(page).nth(2)).first()).toHaveText(
    `Olivia Owner ${replaced('assignee')} Carl Colleague left the workspace.`,
  );
});

test('shows a long history whole, newest first', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  const rounds = Array.from({ length: 60 }, (_, n) => `Round ${String(n + 1)}`);
  await cardHistory(
    id,
    owner,
    rounds.map((summary) => ({ type: 'SUBMITTED', summary })),
  );
  await openAs(page, owner, cardAddress);
  const asked = await received(async () => {
    await showHistory(page);
    await expect(entries(page)).toHaveCount(61);
  });
  expect(asked.filter((request) => request.endsWith('/changes'))).toHaveLength(3);
  await expect(entries(page).getByText(/^Round /)).toHaveText([...rounds].reverse());
  await expect(lines(entries(page).last()).first()).toHaveText('Carl Colleague created the card');
});

test('says that the older history could not be read', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  await cardHistory(
    id,
    owner,
    Array.from({ length: 30 }, () => ({ type: 'STARTED' })),
  );
  await openAs(page, owner, cardAddress);
  // A refusal that is not tried again by itself.
  await page.route(historyUrl(id), (route) => refuse(route, 429, 'RATE_LIMITED'));
  await showHistory(page);
  const failure = panel(page).getByRole('alert');
  await expect(failure).not.toContainText('history');
  await expect(failure).toHaveText(/Too many/);
  await page.unroute(historyUrl(id));

  await page.route(laterPages(id), (route) => refuse(route, 429, 'RATE_LIMITED'));
  let later = 0;
  page.on('request', (request) => {
    if (request.url().includes('/changes?cursor=')) later += 1;
  });
  await button(page, 'Try again').click();
  await expect(failure).toHaveText('The history could not be read.');
  // The 25 that were read are the oldest.
  await expect(list(page)).toHaveCount(0);
  await expect(panel(page).getByLabel('Loading')).toHaveCount(0);
  // A page that failed is not asked for again by itself.
  expect(later).toBe(1);
  await page.unroute(laterPages(id));
  await button(page, 'Try again').click();
  await expect(entries(page)).toHaveCount(31);
  await expect(failure).toHaveCount(0);
  await expect(historyHeading(page)).toBeFocused();
});

test('reads the card again when the history is refused', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  await openAs(page, owner, cardAddress);
  await expect(names(page).first()).toBeVisible();
  // Stood in for: access that ends between the two reads.
  await page.route(historyUrl(id), (route) => refuse(route, 404, 'NOT_FOUND'));
  let cardReads = 0;
  page.on('request', (request) => {
    if (request.url().endsWith(`/cards/${id}`)) cardReads += 1;
  });
  await showHistory(page);
  await expect.poll(() => cardReads).toBeGreaterThan(0);
});

test('has a sentence for every kind of change', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  const [ann, bo] = [
    { id: '01900000-0000-7000-8000-0000000000a1', name: 'Ann' },
    { id: '01900000-0000-7000-8000-0000000000b2', name: 'Bo' },
  ];
  const named = {
    METADATA_EDITED: { fields: [{ field: 'TITLE', before: 'A', after: 'B' }] },
    ASSIGNMENT_REPLACED: {
      assignments: [{ role: 'REVIEWER', previous: ann, next: bo, reason: 'MEMBER_LEFT' }],
    },
    // A decision can leave the status as it was.
    RESOLUTION_APPLIED: { fromStatus: 'TO_DO', toStatus: 'TO_DO' },
  };
  const file = {
    attachment: {
      id: ann.id,
      filename: 'notes.txt',
      sizeBytes: 1,
      contentType: 'text/plain',
      state: 'ACTIVE',
    },
  };
  await standIn(
    page,
    id,
    cardChangeTypeSchema.options.map((changeType) => ({
      changeType,
      ...(named as Record<string, object>)[changeType],
      ...(changeType.startsWith('ATTACHMENT') && file),
    })),
  );
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(cardChangeTypeSchema.options.length);
  await expect(entries(page).locator('p:first-child')).toHaveText(
    [
      'created the card',
      'started the work',
      'submitted for review',
      'completed the work',
      'began the review',
      'requested a revision',
      'approved the work',
      'cancelled the card',
      'changed the title',
      'replaced the reviewer: Ann → Bo. Ann left the workspace.',
      'added the file notes.txt',
      'removed the file notes.txt',
      'edited a comment',
      'deleted a comment',
      'asked to delete the card',
      'decided the dispute',
    ]
      .reverse()
      .map((did) => `Carl Colleague ${did}`),
  );
  // The newest is the decision: a status that stayed is no movement.
  await expect(entries(page).first()).not.toContainText('→');
});

test('survives a kind it does not know', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  // Stood in for: a server newer than this tab.
  await standIn(page, id, [{ changeType: 'CREATED' }, { changeType: 'SOMETHING_NEW' }]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page).locator('p:first-child')).toHaveText([
    'Carl Colleague changed the card',
    'Carl Colleague created the card',
  ]);
});

test('says when a change becomes final', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  await cardHistory(id, owner, [
    { type: 'STARTED', closesAt: fromNow(6) },
    { type: 'STARTED', at: fromNow(-10), closesAt: fromNow(-3) },
    { type: 'STARTED', closesAt: fromNow(6), finality: 'UNDER_CASE' },
  ]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(4);
  // Without a zone, as the other times of the list.
  const final = /^Final on \d{1,2} [A-Z][a-z]{2,3}( \d{4})?, \d{2}:\d{2}$/;
  await expect(entries(page).nth(2).getByText(final)).toBeVisible();
  for (const index of [0, 1]) {
    await expect(entries(page).nth(index)).not.toContainText('Final');
  }
});

test('shows the last reason for a revision at once', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  await askRevision(id);
  await cardHistory(id, owner, [
    { type: 'REVISION_REQUESTED', reason: 'The first reason' },
    ...Array.from({ length: 25 }, () => ({ type: 'STARTED' as const })),
    { type: 'REVISION_REQUESTED', reason: 'The second\nreason' },
  ]);
  const later = await holdAnswer(page, laterPages(id), 'GET');
  await openAs(page, owner, cardAddress);
  await later.arrived;
  // The first page holds the older reason only, which is not the one to act on.
  await expect(revision(page)).toHaveText('Revision requested');
  await expect(button(page, 'Show history')).toBeVisible();
  await later.release();
  await expect(revision(page)).toHaveText(/^Revision requestedThe second\s+reason$/);
  expect(await revision(page).locator('p').last().innerText()).toBe('The second\nreason');
  await expect(list(page)).toHaveCount(0);
});

test('says that the reason could not be read', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  await askRevision(id);
  await cardHistory(id, owner, [{ type: 'REVISION_REQUESTED', reason: 'The totals' }]);
  const refuseHistory = () =>
    page.route(historyUrl(id), (route) => refuse(route, 429, 'RATE_LIMITED'));
  await refuseHistory();
  await openAs(page, owner, cardAddress);
  await expect(revision(page).getByRole('alert')).toHaveText('The reason could not be read.');
  await page.unroute(historyUrl(id));
  await revision(page).getByRole('button', { name: 'Try again' }).click();
  await expect(revision(page)).toHaveText('Revision requestedThe totals');
  await expect(revision(page)).toBeFocused();
  // A reason that was read is taken away when the next read fails: there can be a newer one.
  await refuseHistory();
  await comeBack(page);
  await expect(revision(page).getByRole('alert')).toBeVisible();
  await expect(revision(page)).not.toContainText('The totals');
});

for (const opened of [false, true]) {
  for (const read of ['held', 'failing'] as const) {
    const name = `the history ${opened ? 'open' : 'closed'}, its next read ${read}`;
    test(`never shows the reason of an earlier revision: ${name}`, async ({ page }) => {
      const { owner, id, cardAddress } = await oneCard();
      await askRevision(id);
      await cardHistory(id, owner, [{ type: 'REVISION_REQUESTED', reason: 'The totals' }]);
      await openAs(page, owner, cardAddress);
      await expect(revision(page)).toHaveText('Revision requestedThe totals');
      if (opened) await showHistory(page);
      // Handed in, and seen so by the "Try again" of the card, which reads the card alone: what the
      // history held before stays as old as it was.
      const cardApi = `**/api/cards/${id}`;
      await page.route(cardApi, (route) => refuse(route, 429, 'RATE_LIMITED'));
      await comeBackAndRead(page, historyUrl(id));
      await expect(panel(page).getByRole('alert')).toHaveCount(1);
      await cardHistory(id, owner, [{ type: 'SUBMITTED', summary: 'Corrected.' }]);
      await askRevision(id, false);
      await page.unroute(cardApi);
      await button(page, 'Try again').click();
      await expect(panel(page).getByText('Revision requested')).toHaveCount(0);
      if (opened) await expect(entries(page)).toHaveCount(3);
      // Sent back again.
      await cardHistory(id, owner, [{ type: 'REVISION_REQUESTED', reason: 'The receipts' }]);
      await askRevision(id);
      if (read === 'failing') {
        // A failure that is tried again by itself: it is no error for some seconds.
        await page.route(historyUrl(id), (route) => refuse(route, 503, 'INTERNAL'));
        await comeBack(page);
        await expect(revision(page)).toHaveText('Revision requested');
        await expect(revision(page)).not.toContainText('The totals');
        return;
      }
      const held = await holdAnswer(page, historyUrl(id), 'GET');
      await comeBack(page);
      await held.arrived;
      await expect(revision(page)).toHaveText('Revision requested');
      await held.release();
      await expect(revision(page)).toHaveText('Revision requestedThe receipts');
    });
  }
}

test('keeps nothing of the history after the panel is closed', async ({ page }) => {
  const { owner, address, id } = await oneCard();
  await askRevision(id);
  await cardHistory(id, owner, [{ type: 'REVISION_REQUESTED', reason: 'The totals' }]);
  await openAs(page, owner, address);
  await card(page, TITLE).getByRole('link').click();
  await expect(revision(page)).toHaveText('Revision requestedThe totals');
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
  // Sent back again while the panel was closed: the tab never saw the card without the flag.
  await cardHistory(id, owner, [
    { type: 'SUBMITTED', summary: 'Corrected.' },
    { type: 'REVISION_REQUESTED', reason: 'The receipts' },
  ]);
  const held = await holdAnswer(page, historyUrl(id), 'GET');
  await card(page, TITLE).getByRole('link').click();
  await held.arrived;
  await expect(revision(page)).toHaveText('Revision requested');
  await held.release();
  await expect(revision(page)).toHaveText('Revision requestedThe receipts');
});

for (const finished of ['APPROVED', 'COMPLETED'] as const) {
  test(`shows no reason that a decision has left behind: ${finished}`, async ({ page }) => {
    const { owner, id, cardAddress } = await oneCard();
    await askRevision(id);
    // Stood in for: a decision on a dispute, which the database takes only with its whole case.
    await standIn(page, id, [
      { changeType: 'REVISION_REQUESTED', reason: 'Settled long ago' },
      { changeType: finished },
      { changeType: 'RESOLUTION_APPLIED' },
    ]);
    await openAs(page, owner, cardAddress);
    await showHistory(page);
    await expect(entries(page)).toHaveCount(3);
    await expect(revision(page)).toHaveText('Revision requested');
  });
}

test('asks for the history at every opening, whatever the clock says', async ({ page }) => {
  const { owner, address, id } = await oneCard();
  await openAs(page, owner, address);
  await card(page, TITLE).getByRole('link').click();
  await showHistory(page);
  await expect(entries(page)).toHaveCount(1);
  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
  await cardHistory(id, owner, [{ type: 'STARTED' }]);
  // What was read before now lies in the future.
  await page.clock.setSystemTime(new Date(Date.now() - 60 * 60_000));
  await card(page, TITLE).getByRole('link').click();
  await showHistory(page);
  await expect(entries(page)).toHaveCount(2);
});

test('gives the focus to the place whose "Try again" was pressed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const { owner, id, cardAddress } = await oneCard();
  await askRevision(id);
  await cardHistory(id, owner, [{ type: 'REVISION_REQUESTED', reason: 'The totals' }]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(2);
  await page.route(historyUrl(id), (route) => refuse(route, 429, 'RATE_LIMITED'));
  await comeBack(page);
  // One under "Revision requested", one above the history.
  await expect(panel(page).getByRole('alert')).toHaveCount(2);
  await page.unroute(historyUrl(id));
  await button(page, 'Try again').last().click();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  await expect(historyHeading(page)).toBeFocused();
  // And the upper one, while the history failed with it.
  await page.route(historyUrl(id), (route) => refuse(route, 429, 'RATE_LIMITED'));
  await comeBack(page);
  await expect(panel(page).getByRole('alert')).toHaveCount(2);
  await page.unroute(historyUrl(id));
  await button(page, 'Try again').first().click();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  await expect(revision(page)).toBeFocused();
});

test('moves a lost focus to "Card not found"', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const { owner, id, cardAddress } = await oneCard();
  await openAs(page, owner, cardAddress);
  await expect(names(page).first()).toBeVisible();
  // Stood in for: a card that is gone before its history is asked for.
  for (const url of [historyUrl(id), `**/api/cards/${id}`]) {
    await page.route(url, (route) => refuse(route, 404, 'NOT_FOUND'));
  }
  await button(page, 'Show history').press('Enter');
  await expect(panel(page).getByRole('heading', { name: 'Card not found' })).toBeFocused();
});

test('leaves a focus on the board when the card is gone', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const { owner, id, cardAddress } = await oneCard();
  await openAs(page, owner, cardAddress);
  await expect(names(page).first()).toBeVisible();
  const link = card(page, TITLE).getByRole('link');
  await link.focus();
  await page.route(`**/api/cards/${id}`, (route) => refuse(route, 404, 'NOT_FOUND'));
  await comeBack(page);
  await expect(panel(page).getByRole('heading', { name: 'Card not found' })).toBeVisible();
  await expect(link).toBeFocused();
});

test('stops reading once a card that asked for a revision is gone', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const { owner, id, cardAddress } = await oneCard();
  await askRevision(id);
  await cardHistory(id, owner, [{ type: 'REVISION_REQUESTED', reason: 'The totals' }]);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(entries(page)).toHaveCount(2);
  const reads: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes(`/cards/${id}`)) reads.push(request.url());
  });
  // Gone with its history: a refused history reads the card again, which must not go round.
  for (const url of [historyUrl(id), `**/api/cards/${id}`]) {
    await page.route(url, (route) => refuse(route, 404, 'NOT_FOUND'));
  }
  await comeBack(page);
  await expect(panel(page).getByRole('heading', { name: 'Card not found' })).toBeFocused();
  // Nothing announces that no further request comes: a loop would send hundreds in this second.
  await page.waitForTimeout(1_000);
  expect(reads.length).toBeLessThanOrEqual(6);
  await expect(panel(page).getByRole('heading', { name: 'Card not found' })).toBeFocused();
});

test('reads a refused history again with the "Try again" of the card', async ({ page }) => {
  const { owner, id, cardAddress } = await oneCard();
  await openAs(page, owner, cardAddress);
  await expect(names(page).first()).toBeVisible();
  await page.route(historyUrl(id), (route) => refuse(route, 404, 'NOT_FOUND'));
  await showHistory(page);
  await expect(panel(page).getByRole('alert')).toHaveCount(1);
  await page.route(`**/api/cards/${id}`, (route) => refuse(route, 429, 'RATE_LIMITED'));
  await comeBackAndRead(page, `**/api/cards/${id}`);
  await expect(panel(page).getByRole('alert')).toHaveCount(2);
  await page.unroute(historyUrl(id));
  await page.unroute(`**/api/cards/${id}`);
  await button(page, 'Try again').first().click();
  await expect(entries(page)).toHaveCount(1);
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
});

test('names the zone of a time that is not in the zone above the list', async ({ page }) => {
  const { owner, workspace, id, cardAddress } = await oneCard();
  await setWorkspace(workspace, { timezone: 'Europe/Berlin', reviewRequired: true });
  // One half of the year in summer time, one not: on every day one of the two is not today's zone.
  await cardHistory(
    id,
    owner,
    ['01', '07'].map((month) => ({
      type: 'STARTED',
      at: new Date(`2025-${month}-15T12:00:00.000Z`),
      closesAt: new Date(`2099-${month}-20T12:00:00.000Z`),
    })),
  );
  const today = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin',
    timeZoneName: 'short',
  })
    .formatToParts(new Date())
    .find(({ type }) => type === 'timeZoneName')?.value;
  const inZone = (zone: string) => (zone === today ? '' : ` ${zone}`);
  await openAs(page, owner, cardAddress);
  await showHistory(page);
  await expect(panel(page).getByText(`Newest first · ${String(today)}`)).toBeVisible();
  await expect(lines(entries(page).nth(0))).toHaveText([
    'Olivia Owner started the work',
    `15 Jul 2025, 14:00${inZone('CEST')}`,
    `Final on 20 Jul 2099, 14:00${inZone('CEST')}`,
  ]);
  await expect(lines(entries(page).nth(1))).toHaveText([
    'Olivia Owner started the work',
    `15 Jan 2025, 13:00${inZone('CET')}`,
    `Final on 20 Jan 2099, 13:00${inZone('CET')}`,
  ]);
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    const { owner, id, cardAddress } = await oneCard();
    await askRevision(id);
    await cardHistory(id, owner, [
      {
        type: 'METADATA_EDITED',
        fields: [['DESCRIPTION', null, 'Check every line. '.repeat(40)]],
      },
      { type: 'REVISION_REQUESTED', reason: 'The totals' },
    ]);
    await openAs(page, owner, cardAddress);
    await expect(revision(page)).toHaveText('Revision requestedThe totals');
    // The panel slides in from below: what is measured on the way can be short by a rounding.
    await settled(page);
    await expectFingerSize(button(page, 'Show history'));
    await button(page, 'Show history').press('Enter');
    await expect(historyHeading(page)).toBeFocused();
    await expect(entries(page)).toHaveCount(3);
    const showAll = button(page, 'Show all');
    await expectFingerSize(showAll);
    await expectAccessible(page);
    await page.keyboard.press('Tab');
    await expect(showAll).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(showAll).toHaveCount(0);
    await expect(panel(page).getByText('After').locator('..')).toBeFocused();
    await page.route(historyUrl(id), (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBack(page);
    await expect(panel(page).getByRole('alert')).toHaveCount(2);
    for (const again of await button(page, 'Try again').all()) await expectFingerSize(again);
    await expectAccessible(page);
  });
}
