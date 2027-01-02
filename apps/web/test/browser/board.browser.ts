// The page of one board: its columns and cards, which answer wins when two disagree, the time that
// deadlines are read against, and its layout on every width. Nothing is stood in for, except where
// a test says so.
import { expect, type Page, test } from '@playwright/test';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress, verifiedAccount } from './accounts';
import {
  boardUrl,
  boardWithPeople,
  card,
  column,
  createdCard,
  inMinutes,
  insertedCard,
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
  insertedOrganization,
  insertedWorkspace,
  link,
  main,
  open,
  openAs,
  received,
  refuse,
  setAccess,
  setStatusName,
  setWorkspace,
} from './organizations';
import { webOrigin } from './stack';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const columns = (page: Page) => page.getByRole('region', { name: 'Columns' });
const columnNames = (page: Page) => columns(page).getByRole('heading', { level: 2 });
const switcher = (page: Page) => page.getByRole('group', { name: 'Column' }).getByRole('button');
const sizes = (page: Page) =>
  columns(page).evaluate((element) => ({
    shown: element.clientWidth,
    whole: element.scrollWidth,
    page: document.documentElement.scrollWidth,
  }));
const ON_HOLD = 'On hold — assignee unavailable';

test.describe('the content', () => {
  test("shows a column for every status of the policy, with the workspace's names", async ({
    page,
  }) => {
    const { owner, workspace, board, address } = await boardWithPeople();
    await setStatusName(workspace, 'AWAITING_REVIEW', 'Queue');
    await insertedCard(board, owner, { title: 'Match the invoices', status: 'IN_REVIEW' });
    await openAs(page, owner, address);
    await expect(heading(page, 'Q1 close')).toBeFocused();
    await expect(page).toHaveTitle('Board · Workaholyx');
    await expect(columnNames(page)).toHaveText([
      'To Do',
      'In Progress',
      'Queue',
      'In Review',
      'Done',
    ]);
    await expect(column(page, 'In Review').getByRole('article')).toHaveCount(1);
    await expect(column(page, 'Queue').getByText('No cards')).toBeVisible();
    await expect(main(page).getByText('No cards')).toHaveCount(4);
    await setWorkspace(workspace, { reviewRequired: false });
    await comeBack(page);
    await expect(columnNames(page)).toHaveText(['To Do', 'In Progress', 'Done']);
  });

  test('shows no cancelled card', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'Kept' });
    await insertedCard(board, owner, { title: 'Dropped', status: 'CANCELLED' });
    await openAs(page, owner, address);
    await expect(main(page).getByRole('article')).toHaveCount(1);
    await expect(main(page)).not.toContainText('Dropped');
    await expect(main(page)).not.toContainText('Cancelled');
  });

  test('counts what the columns show', async ({ page }) => {
    const { owner, workspace, board, address } = await boardWithPeople();
    const late = { dueAt: inMinutes(-60) };
    await insertedCard(board, owner, { title: 'Late', ...late });
    await insertedCard(board, owner, { title: 'Soon', dueAt: inMinutes(60) });
    await insertedCard(board, owner, { title: 'Later', dueAt: inMinutes(3 * 24 * 60) });
    await insertedCard(board, owner, { title: 'Finished', status: 'DONE', ...late });
    await insertedCard(board, owner, { title: 'Dropped', status: 'CANCELLED', ...late });
    await openAs(page, owner, address);
    await expect(
      main(page).getByText('Review on · GMT+7 · 4 cards · 1 overdue · 1 due within 24h', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(column(page, 'To Do').getByText('3', { exact: true })).toBeVisible();
    await expect(column(page, 'Done').getByText('1', { exact: true })).toBeVisible();

    const other = await insertedBoard(workspace, owner, { name: 'Vendors' });
    await insertedCard(other, owner, { title: 'Only one' });
    await setWorkspace(workspace, { reviewRequired: false });
    await open(page, `/boards/${other}`);
    await expect(
      main(page).getByText('Review off · GMT+7 · 1 card', { exact: true }),
    ).toBeVisible();
  });

  test('says that an archived board is read-only', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    const banner = main(page).getByRole('status').filter({ hasText: 'Archived — read-only' });
    await openAs(page, owner, address);
    await expect(heading(page, 'Q1 close')).toBeVisible();
    await expect(banner).toHaveCount(0);
    await archiveBoard(board, owner);
    for (const path of [address, `${address}/settings`]) {
      await open(page, path);
      await expect(banner).toBeVisible();
      await expect(banner.locator('svg')).toHaveClass(/lucide-archive/);
      // A banner, not a block: a line below it and no rounded corners.
      await expect(banner).toHaveCSS('border-bottom-width', '1px');
      await expect(banner).toHaveCSS('border-top-left-radius', '0px');
    }
  });

  test('keeps the initials of two characters without a space on one line', async ({ page }) => {
    const owner = await verifiedAccount('\u5c71\u7530 \u592a\u90ce');
    const organization = await insertedOrganization({ member: owner, name: 'Acme' });
    const workspace = await insertedWorkspace(organization, owner, 'Design');
    const board = await insertedBoard(workspace, owner, { name: 'Q1 close' });
    await insertedCard(board, owner, { title: 'First' });
    await openAs(page, owner, `/boards/${board}`);
    await expect(card(page, 'First')).toBeVisible();
    const initials = page.getByText('\u5c71\u592a', { exact: true });
    await expect(initials).toHaveCount(2);
    // The one in the bar and the small one of the card.
    for (const avatar of await initials.all()) {
      const lines = await avatar.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        return new Set([...text.getClientRects()].map(({ top }) => top)).size;
      });
      expect(lines).toBe(1);
    }
  });
});

test.describe('which answer is shown', () => {
  test('an older answer never replaces a newer one', async ({ page, context }) => {
    const { owner, board, address } = await boardWithPeople({ reviewRequired: false });
    await sessionOf(context, owner);
    await createdCard(context, board, owner, 'First');
    const old = await context.request.get(`${webOrigin()}/api/boards/${board}`);
    await createdCard(context, board, owner, 'Second');
    await open(page, address);
    await expect(card(page, 'Second')).toBeVisible();
    await page.route(boardUrl(board), (route) => route.fulfill({ response: old }));
    await comeBackAndRead(page, boardUrl(board));
    await expect(card(page, 'First')).toBeVisible();
    await expect(card(page, 'Second')).toBeVisible();
    // The rule stops no answer that is newer.
    await page.unroute(boardUrl(board));
    await createdCard(context, board, owner, 'Third');
    await comeBack(page);
    await expect(card(page, 'Third')).toBeVisible();
  });

  test('the read that started later wins at the same revision', async ({ page }) => {
    const { owner, colleague, workspace, board } = await boardWithPeople();
    await insertedCard(board, colleague, { title: 'First' });
    await openAs(page, owner, `/workspaces/${workspace}`);
    await link(page, 'Q1 close').click();
    await expect(card(page, 'First')).toBeVisible();
    const earlier = await holdAnswer(page, boardUrl(board), 'GET');
    await comeBack(page);
    await earlier.arrived;
    await deactivateInWorkspace(workspace, colleague);
    await page.goBack();
    await expect(heading(page, 'Design')).toBeVisible();
    await link(page, 'Q1 close').click();
    await expect(card(page, 'First')).toContainText(ON_HOLD);
    await earlier.release();
    // One more full round, so that the late answer had its time.
    await page.route(boardUrl(board), (route) => refuse(route, 429, 'RATE_LIMITED'));
    await comeBackAndRead(page, boardUrl(board));
    await expect(main(page).getByRole('alert')).toBeVisible();
    await expect(card(page, 'First')).toContainText(ON_HOLD);
  });

  test('shows a hold although the revision did not move', async ({ page }) => {
    const { owner, colleague, workspace, board, address } = await boardWithPeople();
    await insertedCard(board, colleague, { title: 'First' });
    await openAs(page, owner, address);
    await expect(card(page, 'First')).toBeVisible();
    await expect(card(page, 'First')).not.toContainText('On hold');
    await deactivateInWorkspace(workspace, colleague);
    await comeBack(page);
    await expect(card(page, 'First')).toContainText(ON_HOLD);
  });
});

test.describe('reading again', () => {
  test('reads the board again when the person or the network comes back', async ({
    page,
    context,
  }) => {
    const { owner, board, address } = await boardWithPeople();
    await openAs(page, owner, address);
    await expect(heading(page, 'Q1 close')).toBeVisible();
    await insertedCard(board, owner, { title: 'While away' });
    await comeBack(page);
    await expect(card(page, 'While away')).toBeVisible();
    await context.setOffline(true);
    await insertedCard(board, owner, { title: 'While offline' });
    await context.setOffline(false);
    await expect(card(page, 'While offline')).toBeVisible();
  });

  test('keeps the cards when a read fails', async ({ page }) => {
    const { owner, workspace, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'First' });
    await openAs(page, owner, address);
    await expect(card(page, 'First')).toBeVisible();
    // The board and its workspace are two reads, and either of them can fail.
    for (const url of [boardUrl(board), `**/api/workspaces/${workspace}`]) {
      await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
      await comeBackAndRead(page, url);
      const error = main(page).getByRole('alert');
      await expect(error).toContainText('Too many attempts');
      await expect(card(page, 'First')).toBeVisible();
      expect((await error.boundingBox())?.y).toBeLessThan(
        (await card(page, 'First').boundingBox())?.y ?? 0,
      );
      await page.unroute(url);
      await button(page, 'Try again').click();
      await expect(error).toHaveCount(0);
    }
  });

  test('reads the board again after the clock of the device was set back', async ({
    page,
    context,
  }) => {
    const { owner, board, address } = await boardWithPeople();
    await openAs(page, owner, address);
    await expect(heading(page, 'Q1 close')).toBeVisible();
    await insertedCard(board, owner, { title: 'While away' });
    // What was read before now lies in the future.
    await page.clock.setSystemTime(inMinutes(-60));
    await comeBack(page);
    await expect(card(page, 'While away')).toBeVisible();
    await context.setOffline(true);
    await insertedCard(board, owner, { title: 'While offline' });
    // Further back, because the board was read by the clock of before.
    await page.clock.setSystemTime(inMinutes(-120));
    await context.setOffline(false);
    await expect(card(page, 'While offline')).toBeVisible();
  });

  test('reads again with one "Try again" all that failed', async ({ page }) => {
    const { owner, workspace, board, address } = await boardWithPeople();
    await openAs(page, owner, address);
    await expect(heading(page, 'Q1 close')).toBeVisible();
    const urls = [boardUrl(board), `**/api/workspaces/${workspace}`];
    for (const url of urls) await page.route(url, (route) => refuse(route, 429, 'RATE_LIMITED'));
    for (const url of urls) await comeBackAndRead(page, url);
    for (const url of urls) await page.unroute(url);
    const reads = await received(async () => {
      await button(page, 'Try again').click();
      await expect(main(page).getByRole('alert')).toHaveCount(0);
    });
    expect(reads.sort()).toEqual([`GET /boards/${board}`, `GET /workspaces/${workspace}`]);
  });

  test('takes the cards away after a refusal', async ({ page }) => {
    const { owner, organization, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'First' });
    await openAs(page, owner, address);
    await expect(card(page, 'First')).toBeVisible();
    // The board alone: below, its workspace is refused with it and takes the cards away as well.
    await page.route(boardUrl(board), (route) => refuse(route, 403, 'FORBIDDEN'));
    await comeBack(page);
    await expect(heading(page, 'Access suspended')).toBeFocused();
    await expect(main(page)).not.toContainText('First');
    await page.unroute(boardUrl(board));
    await comeBack(page);
    await expect(card(page, 'First')).toBeVisible();
    await setAccess(organization, owner, 'DEACTIVATED');
    await comeBack(page);
    await expect(heading(page, 'Access suspended')).toBeFocused();
    await expect(main(page)).not.toContainText('First');
    await setAccess(organization, owner, 'ACTIVE');
    await comeBack(page);
    await expect(card(page, 'First')).toBeVisible();
    await setAccess(organization, owner, 'ENDED');
    await comeBack(page);
    await expect(heading(page, 'Page not found')).toBeVisible();
    await expect(main(page)).not.toContainText('First');
  });
});

test.describe('who may see it', () => {
  for (const [who, role] of [
    ['a member', 'MEMBER'],
    ['an organization owner without a role', 'OWNER'],
  ] as const) {
    test(`shows the board to ${who}`, async ({ page }) => {
      const { owner, organization, workspace, board, address } = await boardWithPeople();
      await insertedCard(board, owner, { title: 'First' });
      const person = await verifiedAccount();
      await addToOrganization(organization, person, role);
      if (role === 'MEMBER') await addToWorkspace(organization, workspace, person);
      await openAs(page, person, address);
      await expect(heading(page, 'Q1 close')).toBeFocused();
      await expect(card(page, 'First')).toBeVisible();
    });
  }

  test('gives the same page for every board that is not there for the person', async ({ page }) => {
    const { board } = await boardWithPeople();
    const person = await verifiedAccount();
    const unknown = '0190c1de-0000-7000-8000-000000000000';
    const seen = new Set<string>();
    await sessionOf(page.context(), person);
    for (const id of [unknown, 'no-such-id', '..%2Fme', board]) {
      await open(page, `/boards/${id}`);
      await expect(heading(page, 'Page not found')).toBeVisible();
      seen.add(`${await page.title()} ${await main(page).innerText()}`);
    }
    expect([...seen]).toHaveLength(1);
  });

  test('never shows a late board of A to B', async ({ page, context }) => {
    const { owner, workspace, board } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'Secret of A' });
    const other = await verifiedAccount('Person B');
    // By way of the workspace: a board shows only once its workspace has been read too, so without
    // that read nothing could show, whatever became of the late answer.
    await openAs(page, owner, `/workspaces/${workspace}`);
    await expect(link(page, 'Q1 close')).toBeVisible();
    const answer = await holdAnswer(page, boardUrl(board), 'GET');
    await link(page, 'Q1 close').click();
    await answer.arrived;
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (document.body.textContent.includes('Secret of A')) {
          Object.assign(window, { sawA: true });
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await sessionOf(context, other);
    // The window getting the focus is when the page asks again who is signed in.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(accountMenu(page)).toHaveAccessibleName('Account menu, PB');
    await expect(heading(page, 'Page not found')).toBeVisible();
    await answer.release();
    // One more full round, so that the late answer had its time.
    await comeBack(page);
    await expect(heading(page, 'Page not found')).toBeVisible();
    expect(await page.evaluate(() => 'sawA' in window)).toBe(false);
  });
});

test.describe('the time', () => {
  for (const [device, minutes] of [
    ['an hour ahead', 60],
    ['an hour behind', -60],
  ] as const) {
    test(`tells overdue by the server's time: a device ${device}`, async ({ page }) => {
      const { owner, board, address } = await boardWithPeople();
      await insertedCard(board, owner, { title: 'Passed', dueAt: inMinutes(-30) });
      await insertedCard(board, owner, { title: 'Ahead', dueAt: inMinutes(30) });
      await page.clock.install({ time: inMinutes(minutes) });
      await openAs(page, owner, address);
      await expect(card(page, 'Passed')).toContainText('· Overdue');
      await expect(card(page, 'Ahead')).toContainText('Due soon:');
      await expect(main(page).getByText(/2 cards · 1 overdue · 1 due within 24h$/)).toBeVisible();
    });
  }

  test.describe('in New York', () => {
    test.use({ timezoneId: 'America/New_York' });

    test('shows a deadline in the zone of the workspace, not in the one of the browser', async ({
      page,
    }) => {
      const { owner, board, address } = await boardWithPeople();
      await insertedCard(board, owner, { title: 'First', dueAt: new Date('2099-03-05T20:30:00Z') });
      await openAs(page, owner, address);
      await expect(card(page, 'First')).toContainText('6 Mar 2099, 03:30 GMT+7');
    });
  });

  test('catches up with the first answer after the device has slept', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'First', dueAt: inMinutes(20) });
    await page.clock.install();
    await openAs(page, owner, address);
    await expect(card(page, 'First')).toContainText('Due soon:');
    const slept = 8 * 60;
    // The server's clock has gone on too; the real one of the test has not.
    await page.route('**/api/**', async (route) => {
      const response = await route.fetch();
      const date = inMinutes(slept).toUTCString();
      await route.fulfill({ response, headers: { ...response.headers(), date } });
    });
    // Without the timers that were due meanwhile, as a device wakes up.
    await page.clock.setSystemTime(inMinutes(slept));
    await comeBack(page);
    await expect(card(page, 'First')).toContainText('· Overdue');
    // Other reads are still being answered: one that the end of the test cuts off fails the next test.
    await page.unrouteAll({ behavior: 'wait' });
  });

  test('turns overdue while the page is open', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'First', dueAt: inMinutes(20) });
    await page.clock.install();
    await openAs(page, owner, address);
    await expect(card(page, 'First')).toContainText('Due soon:');
    let reads = 0;
    page.on('request', (request) => {
      if (request.url().endsWith(`/api/boards/${board}`)) reads += 1;
    });
    await page.clock.fastForward('21:00');
    await expect(card(page, 'First')).toContainText('· Overdue');
    expect(reads).toBe(0);
  });
});

test.describe('the layout', () => {
  test('fits the columns to the screen', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'First', dueAt: inMinutes(60) });
    await page.setViewportSize({ width: 390, height: 800 });
    await openAs(page, owner, address);
    // One column, as wide as the screen without its gutters.
    await expect(columns(page).getByRole('region')).toHaveCount(1);
    expect((await column(page, 'To Do').boundingBox())?.width).toBe(390 - 2 * 16);
    expect(await sizes(page)).toEqual({ shown: 390, whole: 390, page: 390 });
    await page.setViewportSize({ width: 767, height: 800 });
    await expect(columns(page).getByRole('region')).toHaveCount(1);
    await expect(switcher(page)).toHaveCount(5);
    expect(await sizes(page)).toEqual({ shown: 767, whole: 767, page: 767 });

    for (const width of [768, 1024, 1279]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(columns(page).getByRole('region')).toHaveCount(5);
      await expect(switcher(page)).toHaveCount(0);
      expect((await column(page, 'To Do').boundingBox())?.width).toBeCloseTo(288);
      await expect(columns(page)).toHaveCSS('scroll-snap-type', /^x/);
      await expect(column(page, 'Done')).toHaveCSS('scroll-snap-align', /^start/);
      const medium = await sizes(page);
      expect(medium.whole).toBeGreaterThan(medium.shown);
      expect(medium.page).toBe(width);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    // As wide as the page is beside a scrollbar of 15px, which a headless browser does not show.
    await page.evaluate(() => {
      document.documentElement.style.width = '1265px';
    });
    await expect.poll(() => sizes(page)).toMatchObject({ shown: 1265, whole: 1265 });
    for (const name of ['To Do', 'In Progress', 'Awaiting Review', 'In Review', 'Done']) {
      await expect(column(page, name)).toBeInViewport({ ratio: 0.1 });
      expect((await column(page, name).boundingBox())?.width).toBeGreaterThanOrEqual(220);
    }
  });

  test('gives every card the same least height beside other columns', async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'Without' });
    await insertedCard(board, owner, { title: 'With', dueAt: inMinutes(3 * 24 * 60) });
    await page.setViewportSize({ width: 1280, height: 800 });
    await openAs(page, owner, address);
    const height = async (title: string) => (await card(page, title).boundingBox())?.height;
    await expect(card(page, 'With')).toBeVisible();
    expect(await height('Without')).toBe(120);
    expect(await height('With')).toBe(120);
    // The line with the people is at the bottom, above the padding of 18px.
    const below = await card(page, 'Without').evaluate(
      (element) =>
        element.getBoundingClientRect().bottom -
        (element.lastElementChild?.getBoundingClientRect().bottom ?? 0),
    );
    expect(below).toBeCloseTo(18);
    // The columns stand beside each other from 768px.
    await page.setViewportSize({ width: 768, height: 800 });
    await expect(columns(page).getByRole('region')).toHaveCount(5);
    expect(await height('Without')).toBe(120);
    // On a phone a card is as high as what it holds.
    for (const width of [767, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(columns(page).getByRole('region')).toHaveCount(1);
      expect(await height('Without')).toBeLessThan(120);
    }
  });

  test('switches the column on a phone', async ({ page }) => {
    const { owner, workspace, board, address } = await boardWithPeople();
    await insertedCard(board, owner, { title: 'Doing', status: 'IN_PROGRESS' });
    await page.setViewportSize({ width: 390, height: 800 });
    await openAs(page, owner, address);
    await expect(switcher(page)).toHaveText([
      'To Do 0',
      'In Progress 1',
      'Awaiting Review 0',
      'In Review 0',
      'Done 0',
    ]);
    const pressed = page.getByRole('button', { pressed: true });
    await expect(pressed).toHaveText('To Do 0');
    await expect(card(page, 'Doing')).toBeHidden();
    await switcher(page).first().focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(pressed).toHaveText('In Progress 1');
    await expect(card(page, 'Doing')).toBeVisible();
    await expect(columns(page).getByRole('region')).toHaveCount(1);
    await switcher(page).filter({ hasText: 'In Review' }).click();
    await expect(pressed).toHaveText('In Review 0');
    await expect(pressed).toBeInViewport({ ratio: 0.9 });
    // The column goes with the review policy, so the first one takes its place.
    await setWorkspace(workspace, { reviewRequired: false });
    await comeBack(page);
    await expect(pressed).toHaveText('To Do 0');
    await expect(columns(page).getByRole('region')).toHaveCount(1);
  });

  test("keeps a control of the board's header out from under the bar", async ({ page }) => {
    const { owner, board, address } = await boardWithPeople();
    for (const title of ['First', 'Second', 'Third']) await insertedCard(board, owner, { title });
    // A desktop window at 400% zoom.
    await page.setViewportSize({ width: 320, height: 256 });
    await openAs(page, owner, address);
    const room = () =>
      page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingTop);
    const before = await room();
    // The header holds no error, and its one control is the dock's search, which has its own
    // place: the test puts a control and an error of its own right after the heading.
    await heading(page, 'Q1 close').evaluate((element) => {
      const control = Object.assign(document.createElement('button'), { textContent: 'Inserted' });
      const error = document.createElement('p');
      error.setAttribute('role', 'alert');
      element.after(control, error);
    });
    // The room for an error of the bar is not for one of the page.
    expect(await room()).toBe(before);
    const control = button(page, 'Inserted');
    const gap = async () => {
      const bar = await page.getByRole('banner').boundingBox();
      return ((await control.boundingBox())?.y ?? 0) - (bar?.y ?? 0) - (bar?.height ?? 0);
    };
    const scrollDown = () =>
      page.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
      });
    // Behind the bar, and focused by the page itself, as when a dialog gives the focus back: no key
    // is released then.
    await control.evaluate((element) => {
      window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - 8);
    });
    expect(await gap()).toBeLessThan(0);
    await control.focus();
    await expect.poll(gap).toBeGreaterThanOrEqual(0);

    await switcher(page).first().focus();
    await scrollDown();
    // In Firefox the row of choices is a stop of its own, because it scrolls.
    await expect(async () => {
      await page.keyboard.press('Shift+Tab');
      await expect(control).toBeFocused({ timeout: 200 });
    }).toPass({ intervals: [0] });
    await expect.poll(gap).toBeGreaterThanOrEqual(0);
  });

  test('keeps the rules of the bar from every other header', async ({ page }) => {
    const { owner, address } = await boardWithPeople();
    await openAs(page, owner, address);
    await expect(heading(page, 'Q1 close')).toBeVisible();
    const room = () =>
      page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingTop);
    const before = await room();
    // Outside <main>, where a dialog or a sheet stands.
    await page.evaluate(() => {
      const control = Object.assign(document.createElement('button'), { textContent: 'Inserted' });
      const error = document.createElement('p');
      error.setAttribute('role', 'alert');
      const header = document.createElement('header');
      header.append(control, error);
      document.body.append(header);
    });
    await expect(button(page, 'Inserted')).toHaveCSS('scroll-margin-top', '0px');
    expect(await room()).toBe(before);
  });

  for (const scheme of ['dark', 'light'] as const) {
    test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
      const { owner, workspace } = await boardWithPeople();
      // The longest texts, without a place to break.
      const board = await insertedBoard(workspace, owner, { name: 'B'.repeat(100) });
      await setStatusName(workspace, 'IN_PROGRESS', 'P'.repeat(40));
      await insertedCard(board, owner, { title: 'T'.repeat(200), dueAt: inMinutes(-60) });
      await insertedCard(board, owner, { title: 'Doing', status: 'IN_PROGRESS' });
      await page.emulateMedia({ colorScheme: scheme });
      await openAs(page, owner, `/boards/${board}`);
      await expect(main(page).getByRole('article')).toHaveCount(2);
      for (const width of [390, 1024, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expectAccessible(page);
        expect((await sizes(page)).page).toBe(width);
      }

      await page.setViewportSize({ width: 1024, height: 800 });
      for (let steps = 0; steps < 20; steps += 1) {
        await page.keyboard.press('Tab');
        if (await columns(page).evaluate((element) => element === document.activeElement)) break;
      }
      await expect(columns(page)).toBeFocused();
      await page.keyboard.press('ArrowRight');
      await expect
        .poll(() => columns(page).evaluate((element) => element.scrollLeft))
        .toBeGreaterThan(0);

      await page.setViewportSize({ width: 390, height: 800 });
      for (const choice of await switcher(page).all()) await expectFingerSize(choice);
    });
  }
});

test('shows a board of its own address after another one', async ({ page }) => {
  const { owner, workspace, board, address } = await boardWithPeople();
  await insertedCard(board, owner, { title: 'First' });
  const other = await insertedBoard(workspace, owner, { name: 'Vendors' });
  await openAs(page, owner, address);
  await expect(card(page, 'First')).toBeVisible();
  const answer = await holdAnswer(page, boardUrl(other), 'GET');
  await page
    .getByRole('navigation', { name: 'Location' })
    .getByRole('button', { name: 'Q1 close' })
    .click();
  await page.getByRole('menuitem', { name: 'Vendors' }).click();
  await answer.arrived;
  await expect(main(page)).not.toContainText('First');
  await answer.release();
  await expect(heading(page, 'Vendors')).toBeFocused();
  await expect(main(page)).not.toContainText('First');
});
