// One card in the panel beside its board: its address, every field and state, where the focus goes,
// and the panel at every width. Nothing is stood in for, except where a test says so.
import { expect, type Locator, type Page, test } from '@playwright/test';
import { expectAccessible, settled } from './accessible';
import { clientAddress, verifiedAccount } from './accounts';
import {
  askRevision,
  boardUrl,
  boardWithPeople,
  cancelCard,
  card,
  column,
  disputeCard,
  inMinutes,
  insertedCard,
  moveCard,
  requestDeletion,
  retitleCard,
} from './boards';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  addToOrganization,
  addToWorkspace,
  archiveBoard,
  button,
  comeBack,
  comeBackAndRead,
  deactivateInWorkspace,
  heading,
  holdAnswer,
  insertedBoard,
  insertMembers,
  link,
  open,
  openAs,
  received,
  refuse,
} from './organizations';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const TITLE = 'Match the invoices';
const panel = (page: Page) => page.getByRole('dialog');
const title = (page: Page) => panel(page).getByRole('heading', { level: 2 });
const names = (page: Page) => panel(page).locator('dt');
const values = (page: Page) => panel(page).locator('dd');
const cardLink = (page: Page, name: string) => card(page, name).getByRole('link');
const cardUrl = (cardId: string) => `**/api/cards/${cardId}`;
const columns = (page: Page) => page.getByRole('region', { name: 'Columns' });
const at = (address: string) => `${webOrigin()}${address}`;

/** Where the page and the columns are scrolled to. */
const scrolled = async (page: Page) => [
  await page.evaluate(() => window.scrollY),
  await columns(page).evaluate((element) => element.scrollLeft),
];

/** One round of the browser's queue: what Radix does after the panel is mounted again is done. */
const tick = (page: Page) => page.evaluate(() => new Promise((done) => setTimeout(done)));

const hasFocusInside = (page: Page) =>
  page.evaluate(() => document.activeElement?.closest('[role="dialog"]') != null);

/** From the title: Tab to Close and back, after which the keyboard scrolls the text of the panel. */
async function expectKeyboardScrolls(page: Page): Promise<void> {
  // "Show history" is the one control inside the text, so Tab passes it on the way to Close.
  for (const name of ['Show history', 'Close card']) {
    await page.keyboard.press('Tab');
    await expect(button(page, name)).toBeFocused();
  }
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  const body = title(page).locator('..');
  await expect(body).toBeFocused();
  const scrolledTo = () => body.evaluate((element) => element.scrollTop);
  // Reaching the button has scrolled to it.
  await page.keyboard.press('Home');
  await expect.poll(scrolledTo).toBe(0);
  await page.keyboard.press('PageDown');
  await expect.poll(scrolledTo).toBeGreaterThan(0);
}

/**
 * Keeps back what the page would do in a next task without a delay, which is how the query library
 * hands on an answer. `letGo` then does all of it in one step.
 */
async function holdResults(page: Page) {
  const held = await page.evaluateHandle(() => {
    const real = window.setTimeout.bind(window);
    const waiting: TimerHandler[] = [];
    window.setTimeout = ((run: TimerHandler, ms?: number) =>
      ms ? real(run, ms) : waiting.push(run)) as typeof window.setTimeout;
    return {
      waiting,
      letGo: () => {
        for (let run = waiting.shift(); run !== undefined; run = waiting.shift()) {
          (run as () => void)();
        }
        window.setTimeout = real;
      },
    };
  });
  return {
    count: () => held.evaluate(({ waiting }) => waiting.length),
    letGo: () =>
      held.evaluate(({ letGo }) => {
        letGo();
      }),
  };
}

async function box(target: Locator) {
  const found = await target.boundingBox();
  if (found === null) throw new Error('The element is not shown.');
  return found;
}

/** The board with one card, which its owner opens at `address`. */
async function oneCard(options: Partial<Parameters<typeof insertedCard>[2]> = {}) {
  const team = await boardWithPeople();
  const id = await insertedCard(team.board, team.colleague, { title: TITLE, ...options });
  return { ...team, id, cardAddress: `${team.address}/cards/${id}` };
}

test.describe('the address', () => {
  for (const width of [390, 1280]) {
    test(`opens a card at its own address, and Back closes it: ${String(width)}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 500 });
      const { owner, board, address, cardAddress } = await oneCard({ status: 'DONE' });
      for (let n = 1; n <= 8; n += 1) {
        await insertedCard(board, owner, { title: `Filler ${String(n)}`, status: 'DONE' });
      }
      const other = await insertedCard(board, owner, { title: 'Other' });
      await openAs(page, owner, address);
      if (width === 390)
        await page.getByRole('group', { name: 'Column' }).getByText('Done').click();
      else
        await columns(page).evaluate((element) => {
          element.scrollTo({ left: 10_000 });
        });
      await cardLink(page, 'Filler 8').scrollIntoViewIfNeeded();
      const before = await scrolled(page);
      await cardLink(page, 'Filler 8').click();
      await expect(title(page)).toHaveText('Filler 8');
      await expect(page).not.toHaveURL(at(address));
      await expect(page).toHaveTitle('Board · Workaholyx');
      await page.goBack();
      await expect(panel(page)).toHaveCount(0);
      await expect(page).toHaveURL(at(address));
      expect(await scrolled(page)).toEqual(before);
      await page.goForward();
      await expect(title(page)).toHaveText('Filler 8');
      // A reload keeps the card, and what Back does for it.
      await page.reload();
      await expect(title(page)).toHaveText('Filler 8');
      // Twice before the browser has gone back: one step, not two. Scheduled, so that a second step,
      // which would leave the app, fails what follows and not this call.
      await button(page, 'Close card').evaluate((element: HTMLElement) => {
        setTimeout(() => {
          element.click();
          element.click();
        });
      });
      await expect(panel(page)).toHaveCount(0);
      await expect(page).toHaveURL(at(address));
      if (width === 390) return;
      // Beside the board another card takes the panel, and one Back still closes it.
      await cardLink(page, TITLE).click();
      await expect(page).toHaveURL(at(cardAddress));
      await cardLink(page, 'Other').click();
      await expect(title(page)).toHaveText('Other');
      await expect(page).toHaveURL(at(`${address}/cards/${other}`));
      await page.keyboard.press('Escape');
      await expect(panel(page)).toHaveCount(0);
      await expect(page).toHaveURL(at(address));
    });
  }

  test('opens the address directly, and after a sign-in', async ({ page }) => {
    const { owner, address, cardAddress } = await oneCard();
    await open(page, cardAddress);
    await expect(page).toHaveURL(/\/sign-in\?next=/);
    await page.getByLabel('Email').fill(owner.email);
    await page.getByLabel('Password', { exact: true }).fill(owner.password);
    await button(page, 'Sign in').click();
    await expect(title(page)).toHaveText(TITLE);
    await expect(page).toHaveURL(at(cardAddress));

    await open(page, '/settings');
    await expect(heading(page, 'Settings')).toBeVisible();
    await open(page, cardAddress);
    await expect(title(page)).toBeFocused();
    await expect(page).toHaveTitle('Board · Workaholyx');
    await expect(card(page, TITLE)).toBeAttached();
    await button(page, 'Close card').click();
    await expect(panel(page)).toHaveCount(0);
    // Not back to the settings: the board of this card is what was asked for.
    await expect(page).toHaveURL(at(address));
    await expect(heading(page, 'Q1 close')).toBeVisible();
    await expect(page).toHaveTitle('Board · Workaholyx');
    await expect(cardLink(page, TITLE)).toBeFocused();
  });

  test('adds one entry for two clicks before the page has answered', async ({ page }) => {
    const { owner, address, cardAddress } = await oneCard();
    await openAs(page, owner, address);
    await cardLink(page, TITLE).evaluate((element: HTMLElement) => {
      setTimeout(() => {
        element.click();
        element.click();
      });
    });
    await expect(title(page)).toHaveText(TITLE);
    await expect(page).toHaveURL(at(cardAddress));
    await button(page, 'Close card').click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page).toHaveURL(at(address));
  });

  test('closes again after a second entry of the same card', async ({ page }) => {
    const { owner, address } = await oneCard();
    await openAs(page, owner, address);
    await cardLink(page, TITLE).click();
    await expect(title(page)).toBeFocused();
    await page.evaluate(() => {
      window.history.pushState(window.history.state, '', window.location.href);
    });
    await button(page, 'Close card').evaluate(
      (element: HTMLElement) =>
        new Promise((done) => {
          window.addEventListener(
            'popstate',
            () => {
              done(true);
            },
            { once: true },
          );
          element.click();
        }),
    );
    await button(page, 'Close card').click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page).toHaveURL(at(address));
  });

  test('opens an ID in upper case as the card it is', async ({ page }) => {
    const { owner, address, id } = await oneCard();
    await openAs(page, owner, `${address}/cards/${id.toUpperCase()}`);
    await expect(title(page)).toHaveText(TITLE);
    await expect(cardLink(page, TITLE)).toHaveAttribute('aria-current', 'true');
    await button(page, 'Close card').click();
    await expect(cardLink(page, TITLE)).toBeFocused();
  });

  test('keeps the board when nothing answers', async ({ page }) => {
    const { owner, address, cardAddress } = await oneCard();
    await openAs(page, owner, address);
    await expect(card(page, TITLE)).toBeVisible();
    // Neither the web server nor the API.
    await page.route('**/*', (route) => route.abort());
    await cardLink(page, TITLE).click();
    await expect(page).toHaveURL(at(cardAddress));
    await expect(title(page)).toHaveText(TITLE);
    await expect(button(page, 'Try again')).toBeVisible();
    await expect(page.getByRole('article', { includeHidden: true })).toHaveCount(1);
    await page.unroute('**/*');
    await button(page, 'Try again').click();
    await expect(names(page).first()).toHaveText('Assignee');
    await expect(title(page)).toBeFocused();
  });
});

test.describe('what it shows', () => {
  test('shows every field of the card', async ({ page }) => {
    const { owner, colleague, board, address } = await boardWithPeople();
    const full = await insertedCard(board, colleague, {
      title: TITLE,
      status: 'DONE',
      priority: 'HIGH',
      reviewer: owner,
      description: 'First line\nSecond line',
      dueAt: new Date('2026-03-12T10:00:00.000Z'),
      completedAt: new Date('2026-03-10T04:02:00.000Z'),
    });
    const bare = await insertedCard(board, colleague, { title: 'Bare', priority: 'LOW' });
    await openAs(page, owner, `${address}/cards/${full}`);
    await expect(title(page)).toHaveText(TITLE);
    await expect(panel(page).getByText('Done', { exact: true })).toBeVisible();
    await expect(names(page)).toHaveText(['Assignee', 'Reviewer', 'Due', 'Completed', 'Priority']);
    await expect(values(page)).toHaveText([
      /Carl Colleague$/,
      /Olivia Owner$/,
      '12 Mar 2026, 17:00 GMT+7',
      '10 Mar 2026, 11:02 GMT+7',
      /High$/,
    ]);
    await expect(panel(page).getByRole('heading', { level: 3 })).toHaveText([
      'Description',
      'History',
    ]);
    const text = panel(page).getByText('First line');
    await expect(text).toBeVisible();
    // Not `toHaveText()`, which takes a line break for a space.
    expect(await text.innerText()).toBe('First line\nSecond line');

    await open(page, `${address}/cards/${bare}`);
    await expect(panel(page).getByText('To Do', { exact: true })).toBeVisible();
    await expect(names(page)).toHaveText(['Assignee', 'Due', 'Priority']);
    await expect(values(page)).toHaveText([/Carl Colleague$/, 'No due date', /Low$/]);
    await expect(panel(page).getByText('No description')).toBeVisible();
    await expect(panel(page).getByText('Revision requested')).toHaveCount(0);
    await askRevision(bare);
    await comeBack(page);
    await expect(panel(page).getByText('Revision requested', { exact: true })).toBeVisible();
  });

  test('shows every state of a card', async ({ page }) => {
    const { owner, colleague, organization, workspace, board, address } = await boardWithPeople();
    const [second] = await insertMembers(organization, [{ name: 'Dana Second' }]);
    if (second === undefined) throw new Error('No member was inserted.');
    await addToWorkspace(organization, workspace, second);
    const all = await insertedCard(board, colleague, {
      title: 'Every state',
      status: 'DONE',
      outcome: 'OPEN',
      // An hour over six days, so that the count does not depend on when the page reads it.
      finalAt: inMinutes(6 * 24 * 60 + 60),
    });
    await disputeCard(all, 'AUTOMATIC_CONFLICT');
    await requestDeletion(all, inMinutes(6 * 24 * 60 + 60));
    const both = await insertedCard(board, colleague, { title: 'Both', reviewer: second });
    const reviewed = await insertedCard(board, owner, { title: 'Reviewed', reviewer: colleague });
    await deactivateInWorkspace(workspace, colleague);
    await openAs(page, owner, `${address}/cards/${all}`);
    const states = panel(page).locator('[role="status"], [role="alert"]');
    await expect(states).toHaveText([
      'Conflict — awaiting ownerTwo changes contradict each other. Nobody can change this card until a workspace owner decides.',
      'Deleting in 6dThis card is waiting to be deleted. It can no longer be changed.',
      'Final in 6d.Until then this outcome can still be disputed.',
    ]);

    await open(page, `${address}/cards/${reviewed}`);
    await expect(states).toHaveText([
      'On hold. Carl Colleague can no longer work on this card.No step is possible until a workspace owner chooses a new reviewer. The status stays To Do.',
    ]);

    await deactivateInWorkspace(workspace, second);
    await open(page, `${address}/cards/${both}`);
    await expect(states).toHaveText([
      'On hold. Carl Colleague and Dana Second can no longer work on this card.No step is possible until a workspace owner chooses a new assignee and a new reviewer. The status stays To Do.',
    ]);
  });

  test('says who is held when only the assignee is', async ({ page }) => {
    const { owner, colleague, workspace, id, cardAddress } = await oneCard();
    expect(id).not.toBe('');
    await deactivateInWorkspace(workspace, colleague);
    await openAs(page, owner, cardAddress);
    await expect(panel(page).getByRole('status')).toHaveText(
      'On hold. Carl Colleague can no longer work on this card.No step is possible until a workspace owner chooses a new assignee. The status stays To Do.',
    );
  });

  test('names once a person who holds both roles', async ({ page }) => {
    const { owner, colleague, organization, workspace, board, address } = await boardWithPeople();
    const [namesake] = await insertMembers(organization, [{ name: colleague.name }]);
    if (namesake === undefined) throw new Error('No member was inserted.');
    await addToWorkspace(organization, workspace, namesake);
    const one = await insertedCard(board, colleague, { title: 'One', reviewer: colleague });
    const two = await insertedCard(board, colleague, { title: 'Two', reviewer: namesake });
    await deactivateInWorkspace(workspace, colleague);
    await deactivateInWorkspace(workspace, namesake);
    const text = (who: string) =>
      `On hold. ${who} can no longer work on this card.No step is possible until a workspace owner chooses a new assignee and a new reviewer. The status stays To Do.`;
    await openAs(page, owner, `${address}/cards/${one}`);
    await expect(panel(page).getByRole('status')).toHaveText(text('Carl Colleague'));
    // Two people with one name are two.
    await open(page, `${address}/cards/${two}`);
    await expect(panel(page).getByRole('status')).toHaveText(
      text('Carl Colleague and Carl Colleague'),
    );
  });

  test('names a case by how it began', async ({ page }) => {
    const { owner, board, address, id, cardAddress } = await oneCard();
    const conflicted = await insertedCard(board, owner, { title: 'Two changes' });
    await disputeCard(id, 'MANUAL');
    await disputeCard(conflicted, 'AUTOMATIC_CONFLICT');
    await openAs(page, owner, cardAddress);
    await expect(panel(page).getByRole('status')).toHaveText(
      'Under review by ownerA workspace owner is deciding a dispute. Nobody can change this card until then.',
    );
    // Nothing to do here: closing and reading the history are all.
    await expect(panel(page).getByRole('button')).toHaveCount(2);
    await expect(button(page, 'Show history')).toBeVisible();
    await expect(panel(page).getByRole('link')).toHaveCount(0);
    await open(page, `${address}/cards/${conflicted}`);
    await expect(panel(page).getByRole('status')).toContainText('Conflict — awaiting owner');
  });

  test('names a deletion by how far it is', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    const held = await insertedCard(board, owner, { title: 'Held' });
    const running = await insertedCard(board, owner, { title: 'Running' });
    await requestDeletion(held, inMinutes(-60));
    await disputeCard(held, 'MANUAL');
    await requestDeletion(running, inMinutes(-60), 'PURGE_AUTHORIZED');
    await openAs(page, owner, `${address}/cards/${held}`);
    await expect(panel(page).getByRole('alert')).toHaveText(
      'Deletion on holdThis card cannot be deleted until a workspace owner decides the open dispute.',
    );
    await open(page, `${address}/cards/${running}`);
    await expect(panel(page).getByRole('alert')).toHaveText(
      'Being deletedThis card is being deleted. It can no longer be changed.',
    );
  });

  test('says "Final" only of a settled outcome', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    const done = (
      name: string,
      outcome: 'FINAL' | 'RESOLVED' | 'RESOLUTION' | 'OPEN_PAST_UNVERIFIED' | 'UNDER_CASE',
    ) => insertedCard(board, owner, { title: name, status: 'DONE', outcome });
    const settled = [
      await done('Closed', 'FINAL'),
      await done('Decided', 'RESOLVED'),
      await done('Replaced', 'RESOLUTION'),
    ];
    const unsettled = [
      await done('Waiting', 'OPEN_PAST_UNVERIFIED'),
      await done('Disputed', 'UNDER_CASE'),
    ];
    await openAs(page, owner, address);
    for (const id of settled) {
      await open(page, `${address}/cards/${id}`);
      await expect(panel(page).getByText('Final', { exact: true })).toBeVisible();
    }
    for (const id of unsettled) {
      await open(page, `${address}/cards/${id}`);
      await expect(names(page).first()).toBeVisible();
      await expect(panel(page)).not.toContainText('Final');
    }
  });

  test('says that a card was completed late', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    const dueAt = new Date('2026-03-12T10:00:00.000Z');
    const done = (name: string, completedAt: string) =>
      insertedCard(board, owner, {
        title: name,
        status: 'DONE',
        dueAt,
        completedAt: new Date(completedAt),
      });
    const late = await done('Late', '2026-03-12T10:00:01.000Z');
    const inTime = await done('In time', '2026-03-12T10:00:00.000Z');
    await openAs(page, owner, `${address}/cards/${late}`);
    await expect(values(page).filter({ hasText: 'Completed late' })).toHaveText(
      '12 Mar 2026, 17:00 GMT+7 · Completed late',
    );
    await open(page, `${address}/cards/${inTime}`);
    await expect(names(page).filter({ hasText: 'Completed' })).toBeVisible();
    await expect(panel(page)).not.toContainText('Completed late');
  });

  test('says the same for every card that is not there', async ({ page }) => {
    const { owner, workspace, address } = await boardWithPeople();
    const other = await insertedBoard(workspace, owner, { name: 'Vendors' });
    const elsewhere = await insertedCard(other, owner, { title: 'Elsewhere' });
    const foreign = await boardWithPeople();
    const secret = await insertedCard(foreign.board, foreign.owner, { title: 'Secret' });
    await openAs(page, owner, address);
    const shown: string[] = [];
    for (const id of [elsewhere, secret, '01900000-0000-7000-8000-000000000000', 'no-such-card']) {
      const requests = await received(async () => {
        await open(page, `${address}/cards/${id}`);
        await expect(title(page)).toHaveText('Card not found');
      });
      expect(requests.filter((request) => request.includes('/cards/'))).toHaveLength(
        id === 'no-such-card' ? 0 : 1,
      );
      shown.push(await panel(page).innerText());
      await expect(
        page.getByRole('heading', { name: 'Q1 close', includeHidden: true }),
      ).toBeAttached();
    }
    expect(new Set(shown).size).toBe(1);
    expect(shown[0]).toContain('This card is not on this board, or you cannot open it.');
    await link(page, 'Back to the board').click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page).toHaveURL(at(address));
  });

  test('takes the board away when the access has ended', async ({ page }) => {
    const { organization, workspace, address } = await oneCard();
    const member = await verifiedAccount('Mia Member');
    await addToOrganization(organization, member);
    await addToWorkspace(organization, workspace, member);
    await openAs(page, member, address);
    await expect(card(page, TITLE)).toBeVisible();
    await deactivateInWorkspace(workspace, member);
    await cardLink(page, TITLE).click();
    await expect(heading(page, 'Access suspended')).toBeVisible();
    await expect(page.getByRole('article')).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
  });

  test('an older answer for a card never replaces a newer one', async ({ page, context }) => {
    const { owner, id, cardAddress } = await oneCard();
    await sessionOf(context, owner);
    const old = await context.request.get(`${webOrigin()}/api/cards/${id}`);
    await open(page, cardAddress);
    await expect(title(page)).toHaveText(TITLE);
    // The board gives the title before the card has been read, and a read under way would be the
    // one used after coming back: the card's own rows say that it has ended.
    await expect(names(page).first()).toBeVisible();
    await retitleCard(id, 'Newer', true);
    await comeBack(page);
    await expect(title(page)).toHaveText('Newer');
    // Stood in for: the answer of before the change, arriving late.
    await page.route(cardUrl(id), (route) => route.fulfill({ response: old }));
    await comeBackAndRead(page, cardUrl(id));
    await expect(title(page)).toHaveText('Newer');
    // The rule stops no answer of the same version: a hold and a label do not raise it.
    await page.unroute(cardUrl(id));
    await retitleCard(id, 'Same version', false);
    await comeBack(page);
    await expect(title(page)).toHaveText('Same version');
  });
});

test.describe('the panel', () => {
  test('stands beside the board from 1280px', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    const { owner, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'First' });
    let last = '';
    for (let n = 1; n <= 8; n += 1) {
      last = await insertedCard(board, owner, { title: `Done ${String(n)}`, status: 'DONE' });
    }
    const isInSight = async () => {
      await expect(cardLink(page, 'Done 8')).toBeInViewport();
      await expect
        .poll(async () => {
          const chosen = await box(card(page, 'Done 8'));
          return chosen.x + chosen.width <= (await box(panel(page))).x;
        })
        .toBe(true);
    };
    await openAs(page, owner, `${address}/cards/${last}`);
    await expect(title(page)).toHaveText('Done 8');
    await settled(page);
    await isInSight();
    // The columns keep their width and scroll, and do not shrink into what is left.
    expect((await box(card(page, 'Done 8'))).width).toBeCloseTo(288);
    const sheet = await box(panel(page));
    expect([sheet.y, sheet.width, sheet.x + sheet.width, sheet.y + sheet.height]).toEqual([
      76, 480, 1264, 584,
    ]);
    // The board is not blocked, and another card takes the panel.
    await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none');
    await columns(page).evaluate((element) => {
      element.scrollTo({ left: 0 });
    });
    await cardLink(page, 'First').click();
    await expect(title(page)).toHaveText('First');
    await expect(panel(page)).toBeVisible();

    await button(page, 'Close card').click();
    await expect(panel(page)).toHaveCount(0);
    await columns(page).evaluate((element) => {
      element.scrollTo({ left: 10_000 });
    });
    await cardLink(page, 'Done 8').click();
    await expect(title(page)).toHaveText('Done 8');
    await settled(page);
    await isInSight();
  });

  for (const width of [390, 1024, 1279]) {
    test(`is modal below 1280px: ${String(width)}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 700 });
      const { owner, address } = await oneCard();
      await openAs(page, owner, address);
      if (width >= 768) await cardLink(page, TITLE).click();
      else await cardLink(page, TITLE).press('Enter');
      await expect(title(page)).toBeFocused();
      await expect(page.locator('body')).toHaveCSS('pointer-events', 'none');
      await expect(heading(page, 'Q1 close')).toHaveCount(0);
      for (let n = 0; n < 6; n += 1) {
        await page.keyboard.press('Tab');
        expect(await hasFocusInside(page)).toBe(true);
      }
    });
  }

  test('lets the keyboard go to the board from 1280px only', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    const { owner, board, address } = await oneCard();
    await insertedCard(board, owner, { title: 'Next' });
    await openAs(page, owner, address);
    await cardLink(page, TITLE).click();
    await expect(title(page)).toBeFocused();
    await button(page, 'Close card').focus();
    await page.keyboard.press('Tab');
    expect(await hasFocusInside(page)).toBe(false);
    await title(page).focus();
    const isOnNext = () =>
      cardLink(page, 'Next').evaluate((element) => element === document.activeElement);
    for (let n = 0; n < 10 && !(await isOnNext()); n += 1) await page.keyboard.press('Shift+Tab');
    await expect(cardLink(page, 'Next')).toBeFocused();

    await page.setViewportSize({ width: 1279, height: 600 });
    await expect(page.locator('body')).toHaveCSS('pointer-events', 'none');
    await expect(title(page)).toBeFocused();
    // Modal, Tab goes round: from the last control to the first.
    await button(page, 'Close card').focus();
    await page.keyboard.press('Tab');
    await expect(title(page).locator('..')).toBeFocused();
    for (const key of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      expect(await hasFocusInside(page)).toBe(true);
    }
  });

  for (const width of [1024, 1280]) {
    test(`scrolls a long card by keyboard after Tab: ${String(width)}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 600 });
      const { owner, address } = await oneCard({
        description: 'A long line of text. '.repeat(300),
      });
      await openAs(page, owner, address);
      await cardLink(page, TITLE).click();
      await expect(names(page).first()).toBeVisible();
      await expectKeyboardScrolls(page);
    });
  }

  const isBeside = (page: Page, name: string) =>
    expect
      .poll(async () => {
        const chosen = await box(card(page, name));
        return chosen.x >= 0 && chosen.x + chosen.width <= (await box(panel(page))).x;
      })
      .toBe(true);

  test('keeps the whole chosen card beside the panel in a middle column', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 700 });
    const { owner, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'Waiting', status: 'AWAITING_REVIEW' });
    await insertedCard(board, owner, { title: 'Reviewing', status: 'IN_REVIEW' });
    await openAs(page, owner, address);
    for (const name of ['Waiting', 'Reviewing']) {
      await cardLink(page, name).click();
      await expect(title(page)).toHaveText(name);
      await settled(page);
      await isBeside(page, name);
      await button(page, 'Close card').click();
      await expect(panel(page)).toHaveCount(0);
    }
  });

  test('follows the open card into another column, beside the board', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    const { owner, board, address, id } = await oneCard();
    await openAs(page, owner, address);
    await cardLink(page, TITLE).click();
    await expect(names(page).first()).toBeVisible();
    await moveCard(id, 'IN_REVIEW');
    await comeBackAndRead(page, boardUrl(board));
    await expect(column(page, 'In Review').getByRole('article')).toHaveCount(1);
    await isBeside(page, TITLE);
  });

  test('follows the open card into another column, on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { owner, board, address, id } = await oneCard();
    await openAs(page, owner, address);
    await cardLink(page, TITLE).click();
    await expect(names(page).first()).toBeVisible();
    // The switcher is behind the panel here, so no finger reaches it: the click is made in the page.
    const done = page.getByRole('button', { name: /^Done/, includeHidden: true });
    await done.evaluate((element: HTMLElement) => {
      element.click();
    });
    // A read in which the card has not moved leaves the chosen column.
    await comeBackAndRead(page, boardUrl(board));
    await expect(done).toHaveAttribute('aria-pressed', 'true');
    await moveCard(id, 'IN_REVIEW');
    await comeBackAndRead(page, boardUrl(board));
    await button(page, 'Close card').click();
    await expect(cardLink(page, TITLE)).toBeFocused();
    await expect(cardLink(page, TITLE)).toBeInViewport();
  });

  test('says the priority under the pointer, and opens the card there', async ({ page }) => {
    const { owner, address } = await oneCard({ priority: 'HIGH' });
    await openAs(page, owner, address);
    const glyph = card(page, TITLE).getByRole('img', { name: 'Priority: High' });
    await glyph.waitFor();
    await card(page, TITLE).hover();
    await settled(page);
    const found = await box(glyph);
    const [x, y] = [found.x + found.width / 2, found.y + found.height / 2];
    const word = await page.evaluate(
      ([atX, atY]) =>
        document.elementFromPoint(atX, atY)?.closest('svg')?.querySelector('title')?.textContent,
      [x, y] as const,
    );
    expect(word).toBe('Priority: High');
    await expect(glyph.locator('..')).toHaveCSS('cursor', 'pointer');
    await page.mouse.click(x, y);
    await expect(title(page)).toHaveText(TITLE);
  });

  for (const width of [1024, 1280]) {
    test(`keeps the board where it is through Try again: ${String(width)}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 600 });
      const { owner, board, address } = await boardWithPeople();
      let last = '';
      for (let n = 1; n <= 12; n += 1) {
        last = await insertedCard(board, owner, { title: `Card ${String(n)}` });
      }
      await openAs(page, owner, address);
      const refuseRead = () => page.route(cardUrl(last), (route) => refuse(route, 500, 'INTERNAL'));
      const height = () => page.evaluate(() => window.scrollY);
      const tryAgain = async () => {
        const before = await height();
        expect(before).toBeGreaterThan(0);
        await page.unroute(cardUrl(last));
        await button(page, 'Try again').click();
        // The button of a first read leaves when the read starts again, not when it is answered.
        await expect(names(page).first()).toHaveText('Assignee');
        await expect(button(page, 'Try again')).toHaveCount(0);
        await expect(title(page)).toBeFocused();
        expect(await height()).toBe(before);
      };
      await refuseRead();
      await cardLink(page, 'Card 12').click();
      await expect(button(page, 'Try again')).toBeVisible();
      await tryAgain();
      // A card that was read keeps what it shows when the next read fails.
      await refuseRead();
      await comeBack(page);
      await expect(button(page, 'Try again')).toBeVisible();
      await expect(names(page).first()).toHaveText('Assignee');
      await tryAgain();
    });
  }

  for (const width of [1024, 1280]) {
    test(`keeps the panel when the board recovers with the card: ${String(width)}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 600 });
      const { owner, board, address } = await boardWithPeople();
      let last = '';
      for (let n = 1; n <= 12; n += 1) {
        last = await insertedCard(board, owner, { title: `Card ${String(n)}` });
      }
      await openAs(page, owner, address);
      await cardLink(page, 'Card 12').click();
      await expect(names(page).first()).toBeVisible();
      const height = () => page.evaluate(() => window.scrollY);
      const before = await height();
      expect(before).toBeGreaterThan(0);
      // Behind a modal panel the button of the board is hidden from roles.
      const buttons = page.getByRole('button', { name: 'Try again', includeHidden: true });
      for (const url of [boardUrl(board), cardUrl(last)]) {
        await page.route(url, (route) => refuse(route, 500, 'INTERNAL'));
      }
      await comeBack(page);
      await expect(buttons).toHaveCount(2);
      await page.unroute(boardUrl(board));
      await page.unroute(cardUrl(last));
      const held = [
        await holdAnswer(page, boardUrl(board), 'GET'),
        await holdAnswer(page, cardUrl(last), 'GET'),
      ];
      // The one in the panel reads both again.
      await panel(page).getByRole('button', { name: 'Try again' }).click();
      await Promise.all(held.map(({ arrived }) => arrived));
      const results = await holdResults(page);
      await Promise.all(held.map(({ release }) => release()));
      await expect.poll(results.count).toBeGreaterThanOrEqual(2);
      await results.letGo();
      await expect(buttons).toHaveCount(0);
      await expect(title(page)).toBeFocused();
      expect(await height()).toBe(before);
    });
  }

  test('scrolls a card by keyboard that opens with a failed read in it', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 600 });
    const { owner, address, id } = await oneCard({
      description: 'A long line of text. '.repeat(300),
    });
    await openAs(page, owner, address);
    await cardLink(page, TITLE).click();
    await expect(names(page).first()).toBeVisible();
    await page.route(cardUrl(id), (route) => refuse(route, 500, 'INTERNAL'));
    await comeBack(page);
    await expect(button(page, 'Try again')).toBeVisible();
    await button(page, 'Close card').click();
    await expect(panel(page)).toHaveCount(0);
    await page.unroute(cardUrl(id));
    // Held, so that the panel opens with the failure of before still in it.
    const held = await holdAnswer(page, cardUrl(id), 'GET');
    await cardLink(page, TITLE).click();
    await expect(button(page, 'Try again')).toBeVisible();
    await held.release();
    await expect(button(page, 'Try again')).toHaveCount(0);
    await expectKeyboardScrolls(page);
  });

  test('closes with a pull of the handle only', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { owner, address } = await oneCard({
      description: 'A long line of text. '.repeat(300),
    });
    // Not by the card's address: the bar that says the person is signed in would be behind the
    // modal panel.
    await openAs(page, owner, address);
    await cardLink(page, TITLE).click();
    await expect(names(page).first()).toBeVisible();
    await settled(page);
    const pull = async (from: Locator, distance: number) => {
      const start = await box(from);
      const [x, y] = [start.x + start.width / 2, start.y + start.height / 2];
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + distance, { steps: 5 });
      await page.mouse.up();
    };
    const handle = panel(page).locator('[data-drag-handle]');
    const top = (await box(panel(page))).y;
    await pull(title(page), 300);
    await settled(page);
    await expect(panel(page)).toBeVisible();
    expect((await box(panel(page))).y).toBe(top);
    // The content scrolls as usual.
    const body = title(page).locator('..');
    await body.hover();
    await page.mouse.wheel(0, 400);
    await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await pull(handle, 60);
    await expect.poll(async () => (await box(panel(page))).y).toBe(top);
    await expect(panel(page)).toBeVisible();
    await pull(handle, 200);
    await expect(panel(page)).toHaveCount(0);
  });

  test('gives the focus back to the card, or to its column', async ({ page }) => {
    const { owner, board, address, id } = await oneCard();
    await insertedCard(board, owner, { title: 'Stays' });
    await openAs(page, owner, address);
    for (const close of [
      () => button(page, 'Close card').click(),
      () => page.keyboard.press('Escape'),
      () => page.goBack(),
    ]) {
      await cardLink(page, TITLE).click();
      await expect(title(page)).toBeFocused();
      await close();
      await expect(panel(page)).toHaveCount(0);
      await expect(cardLink(page, TITLE)).toBeFocused();
    }
    await cardLink(page, TITLE).click();
    await expect(title(page)).toBeFocused();
    await cancelCard(id);
    await comeBack(page);
    await expect(card(page, TITLE)).toHaveCount(0);
    await button(page, 'Close card').click();
    await expect(panel(page)).toHaveCount(0);
    await expect(column(page, 'To Do').getByRole('heading', { level: 2 })).toBeFocused();

    // A phone shows one column: the one of the card that was opened by its address.
    await page.setViewportSize({ width: 390, height: 844 });
    const finished = await insertedCard(board, owner, { title: 'Finished', status: 'DONE' });
    await open(page, `${address}/cards/${finished}`);
    await expect(names(page).first()).toBeVisible();
    await button(page, 'Close card').click();
    await expect(cardLink(page, 'Finished')).toBeFocused();
  });

  test('keeps the focus in the card while the window changes its width', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    const { owner, cardAddress } = await oneCard();
    await openAs(page, owner, cardAddress);
    await expect(title(page)).toBeFocused();
    for (const [width, pointer] of [
      [1279, 'none'],
      [1280, 'auto'],
    ] as const) {
      await page.setViewportSize({ width, height: 700 });
      await expect(page.locator('body')).toHaveCSS('pointer-events', pointer);
      await tick(page);
      await expect(title(page)).toBeFocused();
    }
  });

  for (const scheme of ['dark', 'light'] as const) {
    test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      const { owner, colleague, board, address } = await oneCard({
        description: 'Check the totals.',
        dueAt: inMinutes(-60),
      });
      const disputed = await insertedCard(board, colleague, { title: 'Disputed', reviewer: owner });
      await disputeCard(disputed, 'MANUAL');
      await openAs(page, owner, address);
      await cardLink(page, TITLE).focus();
      // The ring is the card's, not the words'.
      await expect(card(page, TITLE)).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Enter');
      await expect(title(page)).toBeFocused();
      await expect(cardLink(page, TITLE)).toHaveAttribute('aria-current', 'true');
      await expect(card(page, TITLE)).not.toHaveCSS(
        'background-color',
        await card(page, 'Disputed').evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
      );
      await expect(names(page).first()).toBeVisible();
      await expectAccessible(page);
      await page.keyboard.press('Escape');
      await expect(cardLink(page, TITLE)).toBeFocused();

      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, `${address}/cards/${disputed}`);
      await expect(names(page).first()).toBeVisible();
      await expectAccessible(page);
      await expectFingerSize(button(page, 'Close card'));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    });
  }

  test('lifts a card under the pointer only on a board that can change', async ({ page }) => {
    const { owner, board, address } = await oneCard();
    await openAs(page, owner, address);
    const resting = await card(page, TITLE).evaluate(
      (element) => getComputedStyle(element).boxShadow,
    );
    await card(page, TITLE).hover();
    await expect(card(page, TITLE)).not.toHaveCSS('box-shadow', resting);
    await archiveBoard(board, owner);
    await comeBack(page);
    await expect(page.getByText('Archived — read-only')).toBeVisible();
    await card(page, TITLE).hover();
    const cursor = () =>
      cardLink(page, TITLE).evaluate((element) => getComputedStyle(element, '::after').cursor);
    await expect.poll(cursor).toBe('default');
    const glyph = card(page, TITLE).getByRole('img', { name: /^Priority/ });
    await expect(glyph.locator('..')).toHaveCSS('cursor', 'default');
    await expect(card(page, TITLE)).toHaveCSS('box-shadow', resting);
    await expect(card(page, TITLE)).toHaveCSS('translate', 'none');
    // A card of an archived board can still be read.
    await cardLink(page, TITLE).click();
    await expect(title(page)).toHaveText(TITLE);
  });
});
