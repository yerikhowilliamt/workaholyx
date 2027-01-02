// The dock of a board and its search: what is found, where the focus goes, and where the dock stands.
// Nothing is stood in for.
import { expect, type Locator, type Page, test } from '@playwright/test';
import { databaseUrl, runPrefix } from '../../../api/test/integration/global-setup';
import { insertCard } from '../../../api/test/support/fixtures';
import { openSchemaSession } from '../../../api/test/support/schema';
import { expectAccessible, settled } from './accessible';
import { clientAddress } from './accounts';
import { boardWithPeople, card, insertedCard } from './boards';
import { expectFingerSize } from './finger-size';
import { button, main, openAs, setStatusName } from './organizations';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const dock = (page: Page) => page.getByRole('group', { name: 'Board actions' });
const searchButton = (page: Page) => button(page, 'Search cards');
const popover = (page: Page) => page.getByRole('dialog', { name: 'Search cards' });
const input = (page: Page) => popover(page).getByRole('textbox', { name: 'Search card titles' });
const results = (page: Page) => popover(page).getByRole('link');
const none = (page: Page) => popover(page).getByText('No matching cards');
const title = (page: Page) => page.getByRole('dialog').getByRole('heading', { level: 2 });
const columns = (page: Page) => page.getByRole('region', { name: 'Columns' });
const header = (page: Page) => main(page).locator('header');
const panel = (page: Page) =>
  page.getByRole('dialog').filter({ has: page.getByRole('heading', { level: 2 }) });

async function searchFor(page: Page, term: string): Promise<void> {
  await searchButton(page).click();
  await input(page).fill(term);
}

/** One round of the browser's queue: the focus that a closing popover moves has moved. */
const tick = (page: Page) => page.evaluate(() => new Promise((done) => setTimeout(done)));

async function box(target: Locator) {
  const found = await target.boundingBox();
  if (found === null) throw new Error('The element is not shown.');
  return found;
}

test('finds a card by a part of its title', async ({ page }) => {
  const { owner, board, address } = await boardWithPeople();
  // Made in another order than the board's.
  await insertedCard(board, owner, { title: 'December archive', status: 'DONE' });
  const first = await insertedCard(board, owner, { title: 'Check DECEMBER run' });
  await insertedCard(board, owner, { title: 'December dropped', status: 'CANCELLED' });
  await insertedCard(board, owner, { title: 'Close petty cash for december' });
  await insertedCard(board, owner, { title: 'January' });
  await openAs(page, owner, address);
  await expect(card(page, 'January')).toBeVisible();
  await searchFor(page, '  CeMbEr ');
  await expect(results(page)).toHaveText([
    'Check DECEMBER runTo Do',
    'Close petty cash for decemberTo Do',
    'December archiveDone',
    'December droppedCancelled',
  ]);
  await expect(results(page).first()).toHaveAttribute('href', `${address}/cards/${first}`);
  // Closed, it forgets what was typed.
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(searchButton(page)).toBeFocused();
  await searchButton(page).click();
  await expect(input(page)).toHaveValue('');
  await expect(results(page)).toHaveCount(0);
});

for (const width of [390, 1280]) {
  test(`opens the card that was found: ${String(width)}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const { owner, workspace, board, address } = await boardWithPeople();
    await setStatusName(workspace, 'IN_PROGRESS', 'Doing now');
    const id = await insertedCard(board, owner, {
      title: 'Match the invoices',
      status: 'IN_PROGRESS',
    });
    await insertedCard(board, owner, { title: 'Second card' });
    await openAs(page, owner, address);
    await expect(card(page, 'Second card')).toBeVisible();
    await searchFor(page, 'invoices');
    await expect(results(page)).toHaveText(['Match the invoicesDoing now']);
    const opened = async (name: string) => {
      await expect(popover(page)).toHaveCount(0);
      await tick(page);
      await expect(title(page)).toHaveText(name);
      await expect(title(page)).toBeFocused();
    };
    await results(page).click();
    await opened('Match the invoices');
    await expect(page).toHaveURL(`${webOrigin()}${address}/cards/${id}`);
    // Below 1280px the panel covers the board, and the dock with it.
    if (width < 1280) return;

    // The card that is open already, and another one by keyboard.
    await searchFor(page, 'invoices');
    await results(page).click();
    await opened('Match the invoices');
    await searchFor(page, 'second');
    await page.keyboard.press('Tab');
    await expect(results(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await opened('Second card');
    // Escape closes the search and leaves the card open.
    await searchButton(page).click();
    await expect(input(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(popover(page)).toHaveCount(0);
    await expect(searchButton(page)).toBeFocused();
    await expect(title(page)).toHaveText('Second card');
  });
}

test('finds a card by the words it shows', async ({ page }) => {
  const { owner, board, address } = await boardWithPeople();
  // As pasted or typed: a no-break space, two spaces, an accent of its own.
  const made = async (name: string) =>
    `${address}/cards/${await insertedCard(board, owner, { title: name })}`;
  const invoice = await made('Invoice\u00a0123 of March');
  const petty = await made('Close  petty cash');
  const coffee = await made('Cafe\u0301 budget');
  const plain = await made('Plain title');
  await openAs(page, owner, address);
  await expect(card(page, 'Plain title')).toBeVisible();
  await searchButton(page).click();
  for (const [term, found] of [
    ['invoice 123', invoice],
    ['close petty', petty],
    ['caf\u00e9', coffee],
    // And the other way round.
    ['cafe\u0301', coffee],
    ['plain  title', plain],
    ['plain\u00a0title', plain],
  ] as const) {
    await input(page).fill(term);
    await expect(results(page)).toHaveCount(1);
    await expect(results(page)).toHaveAttribute('href', found);
    await input(page).fill('');
    await expect(results(page)).toHaveCount(0);
  }
});

test('says that no card matches', async ({ page }) => {
  const { owner, board, address } = await boardWithPeople();
  await insertedCard(board, owner, { title: 'January' });
  await openAs(page, owner, address);
  await expect(card(page, 'January')).toBeVisible();
  await searchButton(page).click();
  await expect(input(page)).toBeFocused();
  for (const empty of ['', '   ']) {
    await input(page).fill(empty);
    await expect(results(page)).toHaveCount(0);
    await expect(none(page)).toHaveCount(0);
  }
  await input(page).fill('zzz');
  await expect(popover(page).getByRole('status')).toHaveText('No matching cards');
  await expect(results(page)).toHaveCount(0);
  await input(page).fill('jan');
  await expect(results(page)).toHaveCount(1);
  await expect(none(page)).toHaveCount(0);
});

test('gives the focus back after a search', async ({ page }) => {
  const { owner, board, address } = await boardWithPeople();
  await insertedCard(board, owner, { title: 'Stays' });
  await insertedCard(board, owner, { title: 'Dropped', status: 'CANCELLED' });
  await openAs(page, owner, address);
  await expect(card(page, 'Stays')).toBeVisible();
  for (const [term, target] of [
    ['stays', card(page, 'Stays').getByRole('link')],
    // Cancelled, it is not on the board.
    ['dropped', searchButton(page)],
  ] as const) {
    await searchFor(page, term);
    await results(page).click();
    await expect(title(page)).toBeFocused();
    await button(page, 'Close card').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(target).toBeFocused();
  }
});

test('makes room for an open card from 1280px', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { owner, board, address } = await boardWithPeople();
  await insertedCard(board, owner, { title: 'Only' });
  await openAs(page, owner, address);
  await expect(card(page, 'Only')).toBeVisible();
  // Not by its role: a modal panel takes the rest of the page from screen readers.
  const middle = async () => {
    const at = await box(page.locator('[data-dock]'));
    return at.x + at.width / 2;
  };
  await settled(page);
  await expect.poll(middle).toBe(640);

  // In the middle of the board that stays visible, left of the panel.
  await card(page, 'Only').getByRole('link').click();
  await expect(title(page)).toHaveText('Only');
  await settled(page);
  const edge = (await box(panel(page))).x;
  await expect.poll(middle).toBe(edge / 2);
  await searchFor(page, 'only');
  await expect(results(page)).toHaveCount(1);
  await settled(page);
  const shown = await box(popover(page));
  expect(shown.x + shown.width).toBeLessThanOrEqual(edge);
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  // On a low screen the button is in the header, just left of the panel.
  await page.setViewportSize({ width: 1280, height: 560 });
  await searchFor(page, 'only');
  await expect(results(page)).toHaveCount(1);
  await settled(page);
  const low = await box(popover(page));
  expect(low.x + low.width).toBeLessThanOrEqual(edge);
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  // Below 1280px the panel lies over the board, and the dock stays in the middle of the screen.
  await page.setViewportSize({ width: 1279, height: 800 });
  await expect.poll(middle).toBe(639.5);
  await page.setViewportSize({ width: 1280, height: 800 });
  await button(page, 'Close card').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(middle).toBe(640);
});

test('leaves a search opened while a card is closing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { owner, board, address } = await boardWithPeople();
  await insertedCard(board, owner, { title: 'Only' });
  await openAs(page, owner, address);
  await card(page, 'Only').getByRole('link').click();
  await expect(title(page)).toBeFocused();
  await settled(page);
  await button(page, 'Close card').click();
  // Held while it slides away, so that the search is surely opened before the panel has left.
  const slides = (act: 'pause' | 'finish') =>
    panel(page).evaluate((element, how) => {
      const own = element.getAnimations();
      for (const animation of own) animation[how]();
      return own.length;
    }, act);
  expect(await slides('pause')).toBeGreaterThan(0);
  await searchFor(page, 'on');
  await slides('finish');
  await expect(panel(page)).toHaveCount(0);
  await tick(page);
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue('on');
});

test('stays on the screen when the screen becomes low while it is open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const { owner, board, address } = await boardWithPeople();
  for (let n = 1; n <= 10; n += 1) {
    await insertedCard(board, owner, { title: `Card ${String(n)}` });
  }
  await openAs(page, owner, address);
  await expect(card(page, 'Card 10')).toBeVisible();
  await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
  });
  await searchFor(page, 'card 1');
  await expect(results(page)).toHaveCount(2);

  // The dock goes up into the header, which is scrolled out of sight. Only the height changes, so
  // that nothing else renders the search again.
  await page.setViewportSize({ width: 390, height: 480 });
  await expect(popover(page)).toBeInViewport({ ratio: 1 });
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue('card 1');
  await expect
    .poll(async () => (await box(results(page).first())).y - (await box(input(page))).y)
    .toBeGreaterThan(0);
});

for (const width of [390, 1280]) {
  test(`stands where the design says, and hides no card: ${String(width)}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const { owner, board, address } = await boardWithPeople();
    for (let n = 1; n <= 10; n += 1) {
      await insertedCard(board, owner, { title: `Card ${String(n)}` });
    }
    await openAs(page, owner, address);
    await expect(card(page, 'Card 10')).toBeVisible();
    await settled(page);

    // 24px above the bottom of the screen, 12px on a phone, in its middle.
    const at = await box(dock(page));
    expect(800 - at.y - at.height).toBe(width < 768 ? 12 : 24);
    const screen = await page.evaluate(() => document.documentElement.clientWidth);
    expect(Math.abs(at.x + at.width / 2 - screen / 2)).toBeLessThanOrEqual(0.5);
    // One 44px button with a 20px icon, and 12px and 6px around it.
    expect([at.width, at.height]).toEqual([68, 56]);
    const own = await box(searchButton(page));
    expect([own.width, own.height]).toEqual([44, 44]);
    const icon = await box(searchButton(page).locator('svg'));
    expect([icon.width, icon.height]).toEqual([20, 20]);
    await expect(dock(page)).toHaveCSS('backdrop-filter', 'blur(20px)');

    // It comes before the columns, and taking the focus moves nothing.
    await searchButton(page).focus();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.keyboard.press('Tab');
    if (width < 768) {
      // In Firefox the row of choices is a stop of its own, because it scrolls.
      const choices = page.getByRole('group', { name: 'Column' });
      await expect
        .poll(() => choices.evaluate((element) => element.contains(document.activeElement)))
        .toBe(true);
    } else await expect(columns(page)).toBeFocused();

    // A card that the keyboard reaches under the dock is brought above it.
    const linkOf = (name: string) => card(page, name).getByRole('link');
    await linkOf('Card 7').focus();
    await linkOf('Card 8').evaluate((element) => {
      window.scrollBy(0, element.getBoundingClientRect().top - (window.innerHeight - 60));
    });
    await page.keyboard.press('Tab');
    await expect(linkOf('Card 8')).toBeFocused();
    const reached = await box(linkOf('Card 8'));
    expect(reached.y + reached.height).toBeLessThanOrEqual((await box(dock(page))).y);

    // 112px stay free below the last card.
    const below = await card(page, 'Card 10').evaluate((element) => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      const bottom = element.getBoundingClientRect().bottom + window.scrollY;
      return document.documentElement.scrollHeight - bottom;
    });
    expect(Math.round(below)).toBe(112);

    // On a screen at most 580px tall it does not float: it stands at the right of the header.
    await page.evaluate(() => {
      window.scrollTo(0, 0);
    });
    await page.setViewportSize({ width, height: 581 });
    await expect(dock(page)).toHaveCSS('position', 'fixed');
    await expect(page.locator('html')).toHaveCSS('scroll-padding-bottom', '112px');
    await expect(header(page)).toHaveCSS('text-align', 'center');
    await page.setViewportSize({ width, height: 580 });
    await expect(dock(page)).toHaveCSS('position', 'static');
    // Nothing floats there, so the page keeps no room below for the keyboard.
    await expect(page.locator('html')).toHaveCSS('scroll-padding-bottom', '0px');
    await expect(header(page)).toHaveCSS('text-align', 'left');
    const around = await box(header(page));
    const placed = await box(dock(page));
    expect(Math.abs(placed.x + placed.width - (around.x + around.width))).toBeLessThanOrEqual(0.5);
    expect(placed.y).toBeGreaterThanOrEqual(around.y);
    expect(placed.y + placed.height).toBeLessThanOrEqual(around.y + around.height);
    expect((await box(main(page).getByRole('heading', { level: 1 }))).x).toBe(around.x);
  });
}

for (const width of [390, 1280]) {
  test(`keeps its input still on each side of 580px: ${String(width)}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 581 });
    const { owner, board, address } = await boardWithPeople();
    for (let n = 1; n <= 5; n += 1) {
      await insertedCard(board, owner, { title: `Card ${String(n)}` });
    }
    await openAs(page, owner, address);
    await expect(card(page, 'Card 5')).toBeVisible();
    for (const height of [581, 580]) {
      await page.setViewportSize({ width, height });
      // 12px from the dock, on the side it opens to. It is placed again after it has grown, so
      // this is waited for before anything is measured.
      const placed = async () => {
        await settled(page);
        await expect
          .poll(async () => {
            const [own, by] = [await box(popover(page)), await box(dock(page))];
            return Math.round(
              height === 580 ? own.y - by.y - by.height : by.y - own.y - own.height,
            );
          })
          .toBe(12);
      };
      await searchFor(page, 'card 5');
      await expect(results(page)).toHaveCount(1);
      await placed();
      // 420px wide, on a phone what the screen leaves, and its button is marked meanwhile.
      expect((await box(popover(page))).width).toBe(Math.min(420, width - 16));
      await expect(searchButton(page)).not.toHaveCSS('box-shadow', 'none');
      const before = await box(input(page));
      await input(page).fill('card');
      await expect(results(page)).toHaveCount(5);
      await placed();
      expect(await box(input(page))).toEqual(before);
      for (const result of await results(page).all()) {
        await expect(result).toBeInViewport({ ratio: 1 });
      }
      // Above a floating dock the results stand above the input; in the header, below it.
      const first = await box(results(page).first());
      if (height === 580) expect(first.y).toBeGreaterThan(before.y);
      else expect(first.y).toBeLessThan(before.y);
      await page.keyboard.press('Escape');
      await expect(popover(page)).toHaveCount(0);
      await expect(searchButton(page)).toHaveCSS('box-shadow', 'none');
    }
  });
}

const MANY = 500;

/** Cards "Item 1" to "Item 500" in To Do, in one session: one each would open 500 of them. */
async function insertedMany(board: string, email: string): Promise<void> {
  const database = await openSchemaSession({ url: databaseUrl(`${runPrefix()}_web`) });
  try {
    const { rows } = await database.client.query<{ id: string }>(
      'SELECT id FROM users WHERE email = $1',
      [email],
    );
    const user = rows[0]?.id;
    if (user === undefined) throw new Error('The person is not in the test database.');
    for (let n = 1; n <= MANY; n += 1) {
      await insertCard(database.client, {
        boardId: board,
        assigneeUserId: user,
        createdByUserId: user,
        title: `Item ${String(n)}`,
        columnPosition: n,
      });
    }
  } finally {
    await database.close();
  }
}

test('searches a large board', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { owner, board, address } = await boardWithPeople();
  await insertedMany(board, owner.email);
  await openAs(page, owner, address);
  await expect(card(page, `Item ${String(MANY)}`)).toBeAttached();
  await searchButton(page).click();
  // The results must not ask for the page of every card they list.
  const asked: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/cards/')) asked.push(request.url());
  });
  const start = Date.now();
  await input(page).fill('item');
  await expect(results(page)).toHaveCount(MANY);
  // A measurement, not a limit: it includes the round trips of the test itself.
  console.log(`${String(MANY)} results after ${String(Date.now() - start)} ms`);

  // All of them are reached by scrolling inside the popover, which stays on the screen.
  await settled(page);
  await expect(popover(page)).toBeInViewport({ ratio: 1 });
  await expect(input(page)).toBeInViewport({ ratio: 1 });
  await results(page).last().scrollIntoViewIfNeeded();
  await expect(results(page).last()).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  // Nothing tells that nothing will be asked for, so a moment is waited.
  await page.waitForTimeout(1_000);
  expect(asked).toEqual([]);
  await input(page).fill('item 499');
  await results(page).click();
  await expect(title(page)).toHaveText('Item 499');
});

for (const scheme of ['dark', 'light'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    const { owner, workspace, board, address } = await boardWithPeople();
    // The longest texts, without a place to break.
    await setStatusName(workspace, 'IN_PROGRESS', 'P'.repeat(40));
    await insertedCard(board, owner, { title: 'T'.repeat(200), status: 'IN_PROGRESS' });
    await insertedCard(board, owner, { title: 'Short' });
    await page.emulateMedia({ colorScheme: scheme });
    await openAs(page, owner, address);
    await expect(card(page, 'Short')).toBeVisible();
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await searchButton(page).focus();
      await page.keyboard.press('Enter');
      await expect(input(page)).toBeFocused();
      await page.keyboard.type('t');
      await expect(results(page)).toHaveCount(2);
      await expectAccessible(page);
      const shown = await box(popover(page));
      expect(shown.x).toBeGreaterThanOrEqual(0);
      expect(shown.x + shown.width).toBeLessThanOrEqual(width);
      // No result is wider than the popover.
      for (const result of await results(page).all()) {
        expect((await box(result)).width).toBeLessThanOrEqual(shown.width);
        if (width < 768) await expectFingerSize(result);
      }
      if (width < 768) {
        await expectFingerSize(input(page));
        await expectFingerSize(searchButton(page));
      }
      await input(page).fill('zzz');
      await expect(none(page)).toBeVisible();
      await expectAccessible(page);
      await page.keyboard.press('Escape');
      await expect(popover(page)).toHaveCount(0);
      await expect(searchButton(page)).toBeFocused();
    }
  });
}
