import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { plainWebOrigin, webOrigin } from './stack';
import { settled } from './accessible';

const designPage = () => `${webOrigin()}/design-system`;

/** Collects what the policy blocked and what the page printed as a problem, from the start. */
async function watch(page: Page): Promise<{ violations: string[]; problems: string[] }> {
  const violations: string[] = [];
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(error.message));
  await page.exposeFunction('reportViolation', (directive: string) => violations.push(directive));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      (window as unknown as { reportViolation(directive: string): void }).reportViolation(
        event.effectiveDirective,
      );
    });
  });
  return { violations, problems };
}

/** Opens the page and waits until React has taken it over, so that clicks are heard. */
async function open(page: Page, url = designPage()): Promise<void> {
  await page.goto(url, { waitUntil: 'networkidle' });
  await takenOver(page);
}

async function takenOver(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => Object.keys(document).some((key) => key.startsWith('__react'))))
    .toBe(true);
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
const style = (target: Locator, property: string) =>
  target.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

async function expectNoAxeViolation(page: Page, only?: string): Promise<void> {
  await settled(page);
  const axe = new AxeBuilder({ page });
  const { violations } = await (only === undefined ? axe : axe.include(only)).analyze();
  expect(violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html ?? ''}`)).toEqual([]);
}

test('is hidden by default', async ({ request }) => {
  expect((await request.get(`${plainWebOrigin()}/design-system`)).status()).toBe(404);
  expect((await request.get(designPage())).status()).toBe(200);
});

test('shows every state', async ({ page }) => {
  await open(page);
  for (const variant of ['primary', 'secondary', 'ghost', 'destructive']) {
    for (const size of ['sm', 'md', 'lg']) {
      await expect(button(page, `${variant} ${size}`)).toBeEnabled();
    }
    await expect(button(page, `${variant} disabled`)).toBeDisabled();
    await expect(button(page, `${variant} loading`)).toBeDisabled();
    await expect(button(page, `${variant} loading`)).toHaveAttribute('aria-busy', 'true');
    await expect(button(page, `${variant} loading`)).toHaveAttribute('aria-disabled', 'true');
  }
  // A flat fill: no gradient and no shadow.
  const primary = button(page, 'primary md');
  expect(await style(primary, 'background-image')).toBe('none');
  expect(await style(primary, 'box-shadow')).not.toMatch(/[1-9]px/);
  const flat = await style(primary, 'background-color');
  await primary.hover();
  await expect.poll(() => style(primary, 'background-color')).not.toBe(flat);

  // A loading button reads like the enabled one, and turning to loading moves nothing.
  expect(await style(button(page, 'primary loading'), 'color')).toBe(await style(primary, 'color'));
  const save = button(page, 'Save without icon');
  const width = async () => Math.round((await save.boundingBox())?.width ?? 0);
  const before = await width();
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(save).toHaveAttribute('aria-busy', 'true');
  expect(await width()).toBe(before);
  // The loading button keeps the focus and sends nothing twice. Chromium takes the focus off a
  // disabled button only when it paints, so the test reads it after a frame.
  await page.evaluate(
    () =>
      new Promise((painted) => {
        requestAnimationFrame(() => requestAnimationFrame(painted));
      }),
  );
  await expect(save).toBeFocused();
  await page.keyboard.press('Enter');
  await save.click({ force: true });
  await expect(page.getByText('Sent: 1')).toBeVisible();

  const email = page.getByLabel('Email');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(email).toHaveAccessibleDescription('Enter an email address.');
  await expect(page.getByLabel('Name', { exact: true })).toHaveAccessibleDescription(
    'As your colleagues know you.',
  );
  await expect(page.getByLabel('Workspace')).toBeDisabled();
  await expect(page.getByLabel('Description')).toBeEditable();
  await expect(page.getByLabel('Reason')).toHaveAccessibleDescription('Enter a reason.');
  await expect(page.getByLabel('Notes')).toBeDisabled();
  for (const tone of ['success', 'warning', 'danger', 'info', 'case']) {
    await expect(page.getByText(`${tone} chip`, { exact: true })).toBeVisible();
  }
  // A link in the look of the Primary button.
  const link = page.getByRole('link', { name: 'A link that starts something' });
  await page.mouse.move(0, 0);
  await expect.poll(() => style(link, 'background-color')).toBe(flat);

  await button(page, 'Open menu').click();
  await expect(page.getByRole('menuitem', { name: 'Move' })).toHaveAttribute('data-disabled', '');
  await page.keyboard.press('Escape');

  await button(page, 'Delete').hover();
  await expect(page.getByRole('tooltip')).toHaveText('Delete');
  // In steps: Radix closes on a movement that is outside the way from the button to the tooltip.
  await page.mouse.move(0, 0, { steps: 5 });
  await expect(page.locator('[data-radix-popper-content-wrapper]')).toHaveCount(0);

  for (const [trigger, text] of [
    ['Success toast', 'Invitation accepted'],
    ['Error toast', 'The change was not saved'],
    ['Info toast', 'Showing the current order.'],
    ['Warning toast', 'You are offline'],
  ] as const) {
    await button(page, trigger).click();
    await expect(page.getByText(text)).toBeVisible();
  }
  expect(await style(page.getByText('Invitation accepted'), 'font-family')).toContain('Figtree');
  // motion-slow, and not the library's own timing.
  const toast = page.locator('[data-sonner-toast]', { hasText: 'Invitation accepted' });
  expect(await style(toast, 'transition-duration')).toBe('0.32s');
  expect(await style(toast, 'transition-timing-function')).toBe('cubic-bezier(0.16, 1, 0.3, 1)');
});

test('logs no violation while the menu, dialog, tooltip and toasts open', async ({ page }) => {
  const { violations, problems } = await watch(page);
  await open(page);

  await button(page, 'Success toast').click();
  await expect(page.getByText('Invitation accepted')).toBeVisible();
  // The library's own style sheet was applied.
  expect(await style(page.locator('[data-sonner-toaster]'), 'position')).toBe('fixed');

  await button(page, 'Delete').hover();
  await expect(page.getByRole('tooltip')).toBeVisible();

  await button(page, 'Open menu').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();

  await button(page, 'Open dialog').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  // The style the scroll lock adds, with this request's nonce.
  expect(await style(page.locator('body'), 'overflow')).toContain('hidden');

  expect(violations).toEqual([]);
  // Not problems of the page: Firefox's note about how fast it can scroll, and the 401 that says
  // nobody is signed in.
  const expected = /scroll-linked positioning|status of 401/;
  expect(problems.filter((text) => !expected.test(text))).toEqual([]);
});

const cards = (page: Page) =>
  page.locator('section', { has: page.getByRole('heading', { name: 'Cards', exact: true }) });
const card = (page: Page, title: string | RegExp) =>
  cards(page)
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: title }) });

test('shows what a card is about', async ({ page }) => {
  await open(page);
  const reviewed = card(page, 'Reconcile the supplier invoices');
  await expect(reviewed.getByRole('heading')).toHaveText('Reconcile the supplier invoices');
  await expect(reviewed.getByRole('img', { name: 'Priority: High' })).toBeVisible();
  await expect(reviewed.getByText('16 Mar, 15:00 GMT+7')).toBeVisible();
  await expect(reviewed).toContainText('Assignee: Ada Lovelace');
  await expect(reviewed).toContainText('Reviewer: Grace Hopper');
  expect(await style(reviewed, 'border-top-left-radius')).toBe('14px');
  expect(await style(reviewed, 'padding-top')).toBe('18px');
  expect(await style(reviewed, 'row-gap')).toBe('16px');
  // Two small avatars side by side, 4px apart, so that neither hides the other's initials.
  const first = reviewed.getByText('AL', { exact: true });
  const second = reviewed.getByText('GH', { exact: true });
  const assignee = await first.boundingBox();
  const reviewer = await second.boundingBox();
  expect(assignee).toMatchObject({ width: 22, height: 22 });
  expect((reviewer?.x ?? 0) - ((assignee?.x ?? 0) + (assignee?.width ?? 0))).toBe(4);
  // No ring in the card's colour, which only an overlap needs.
  expect(await style(second, 'outline-style')).toBe('none');
  // Initials set tight, so that two wide letters stay inside their circle.
  expect(await style(first, 'letter-spacing')).toMatch(/^(normal|0px)$/);
  expect(await style(first, 'font-weight')).toBe('500');

  const unreviewed = card(page, 'Send the payroll file');
  await expect(unreviewed.getByRole('img', { name: 'Priority: Normal' })).toBeVisible();
  await expect(unreviewed).toContainText('Assignee: Ada Lovelace');
  await expect(unreviewed).not.toContainText('Reviewer:');
  await expect(
    card(page, 'Answer the bank').getByRole('img', { name: 'Priority: Low' }),
  ).toBeVisible();
});

test('keeps a long title and a long word inside the card', async ({ page }) => {
  await open(page);
  const long = card(page, /^Intercompany/);
  const title = await long.getByRole('heading').evaluate((element) => ({
    height: element.clientHeight,
    full: element.scrollHeight,
    width: element.clientWidth,
    needed: element.scrollWidth,
  }));
  // Three lines of 21px, with more text below them.
  expect(title.height).toBe(63);
  expect(title.full).toBeGreaterThan(title.height);
  expect(title.needed).toBeLessThanOrEqual(title.width);
  const section = await cards(page).boundingBox();
  const box = await long.boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
    (section?.x ?? 0) + (section?.width ?? 0),
  );
});

test('keeps its hidden text inside a row that scrolls sideways', async ({ page }) => {
  await open(page);
  // As a board on a narrow desktop (design.md 4.4): the row of cards scrolls, not the page.
  const beyond = await cards(page)
    .getByRole('article')
    .first()
    .evaluate((article) => {
      const row = article.parentElement;
      if (row === null) throw new Error('A card stands in a row.');
      Object.assign(row.style, { display: 'flex', overflowX: 'auto' });
      for (const each of row.querySelectorAll('article')) each.style.minWidth = '220px';
      const root = document.documentElement;
      return { row: row.scrollWidth - row.clientWidth, page: root.scrollWidth - root.clientWidth };
    });
  expect(beyond.row).toBeGreaterThan(0);
  expect(beyond.page).toBe(0);
});

test('shows the two most important states', async ({ page }) => {
  await open(page);
  const states = (title: string) => card(page, title).getByRole('listitem');
  await expect(states('Every state at once')).toHaveText([
    'Conflict — awaiting owner',
    'On hold — assignee and reviewer unavailable',
  ]);
  await expect(states('Waiting for a new assignee')).toHaveText([
    'On hold — assignee unavailable',
    'Deleting in 6d',
  ]);
  await expect(states('Goes away this afternoon')).toHaveText([
    'Deleting at 10 Mar, 17:00 GMT+7',
    'Final in 6d',
  ]);
  // A pending deletion past its time, and a disputed card, which must not say it becomes final.
  await expect(states('Past its deletion day')).toHaveText(['Being deleted']);
  await expect(states('Under dispute')).toHaveText(['Under review by owner']);
  // A case holds a deletion only once it is pending past its time; until then the days count.
  for (const [title, deletion] of [
    ['Held by a case', 'Deletion on hold'],
    ['Challenged before its deletion day', 'Deleting in 6d'],
    ['Authorized beside a case', 'Being deleted'],
  ] as const) {
    await expect(states(title)).toHaveText(['Under review by owner', deletion]);
  }
});

test('names every state beside its icon', async ({ page }) => {
  await open(page);
  for (const [title, text, icon] of [
    ['Every state at once', 'Conflict — awaiting owner', 'git-compare'],
    ['Every state at once', 'On hold — assignee and reviewer unavailable', 'circle-pause'],
    ['Challenged by hand', 'Under review by owner', 'scale'],
    ['Challenged by hand', 'On hold — reviewer unavailable', 'circle-pause'],
    ['Waiting for a new assignee', 'Deleting in 6d', 'trash-2'],
    ['Goes away this afternoon', 'Final in 6d', 'clock'],
    ['Cleanup under way', 'Being deleted', 'trash-2'],
    ['Held by a case', 'Deletion on hold', 'trash-2'],
    ['Cleanup under way', 'Final at 10 Mar, 17:00 GMT+7', 'clock'],
  ] as const) {
    const chip = card(page, title).getByRole('listitem').filter({ hasText: text });
    await expect(chip).toHaveText(text);
    await expect(chip.locator(`svg.lucide-${icon}`)).toBeVisible();
    // A countdown must not shift as its digits change (design.md 3.3).
    expect(await style(chip, 'font-variant-numeric')).toBe('tabular-nums');
  }
  for (const [title, text, icon, colour] of [
    ['Reconcile the supplier invoices', '16 Mar, 15:00 GMT+7', 'calendar', 'tertiary'],
    ['Send the payroll file', 'Due soon: 11 Mar, 10:00 GMT+7', 'calendar-clock', 'state-warning'],
    ['Answer the bank', '9 Mar, 17:00 GMT+7 · Overdue', 'calendar-x', 'state-danger'],
    ['Answer the bank', 'Revision requested', 'corner-up-left', 'muted-foreground'],
    ['Order new chairs', 'Cancelled', 'circle-slash', 'tertiary'],
  ] as const) {
    const part = card(page, title)
      .locator(`span:has(> svg.lucide-${icon})`)
      .filter({ hasText: text });
    await expect(part).toHaveText(text);
    await expect(part).toHaveClass(new RegExp(`(^| )text-${colour}( |$)`));
    // The zone stays quiet, also beside a warning.
    if (text.includes('GMT+7')) {
      await expect(part.getByText('GMT+7', { exact: true })).toHaveClass('text-tertiary');
    }
  }
});

test('shows no chip for a settled outcome', async ({ page }) => {
  await open(page);
  for (const title of ['Window just closed', 'Replaced by a later change', 'Closed last month']) {
    await expect(card(page, title)).toBeVisible();
    await expect(card(page, title).getByRole('listitem')).toHaveCount(0);
  }
  // Done and cancelled cards past their date say nothing about it, and nothing is green.
  for (const title of ['Closed last month', 'Order new chairs']) {
    await expect(card(page, title)).toContainText('9 Mar, 17:00 GMT+7');
    await expect(card(page, title)).not.toContainText('Overdue');
  }
  await expect(cards(page).locator('[class*="state-success"]')).toHaveCount(0);
});

test.describe('in a browser of another zone', () => {
  test.use({ timezoneId: 'America/New_York' });

  test('shows a deadline in the zone of the workspace', async ({ page }) => {
    await open(page);
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(
      'America/New_York',
    );
    await expect(card(page, 'Reconcile the supplier invoices')).toContainText(
      '16 Mar, 15:00 GMT+7',
    );
    await expect(card(page, 'Goes away this afternoon')).toContainText(
      'Deleting at 10 Mar, 17:00 GMT+7',
    );
  });
});

for (const scheme of ['dark', 'light'] as const) {
  test(`sets the theme before the body exists: ${scheme} system`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.addInitScript(() => {
      new MutationObserver((_records, observer) => {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- not there yet
        if (!document.body) return;
        observer.disconnect();
        (window as unknown as { themeAtBody: string }).themeAtBody =
          document.documentElement.dataset.theme ?? 'none';
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(designPage());
    expect(
      await page.evaluate(() => (window as unknown as { themeAtBody: string }).themeAtBody),
    ).toBe(scheme);
  });

  test(`has no accessibility violation: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    await expectNoAxeViolation(page);

    await button(page, 'Success toast').click();
    await button(page, 'Error toast').click();
    await expect(page.getByText('The change was not saved')).toBeVisible();
    await expectNoAxeViolation(page);

    await button(page, 'Open dialog').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectNoAxeViolation(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();

    // Only the menu: while it is open Radix hides the rest of the page from screen readers, which
    // the rules about a whole page report.
    await button(page, 'Open menu').click();
    await expect(page.getByRole('menu')).toBeVisible();
    await expectNoAxeViolation(page, '[role="menu"]');
  });
}

// state-danger-tint of each theme (design.md 2.4).
for (const [scheme, tint] of [
  ['dark', 'rgb(55, 39, 38)'],
  ['light', 'rgb(244, 225, 224)'],
] as const) {
  test(`fills the destructive button: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    const destructive = button(page, 'destructive md');
    // Without the position: hovering may scroll the page.
    const size = async () => {
      const box = await destructive.boundingBox();
      return [box?.width, box?.height];
    };
    const resting = await size();
    expect(await style(destructive, 'background-color')).toBe(tint);
    expect(await style(destructive, 'border-top-width')).toBe('1px');
    expect(await style(destructive, 'box-shadow')).not.toContain('inset');
    expect(await style(button(page, 'destructive disabled'), 'background-color')).toBe(
      'rgba(0, 0, 0, 0)',
    );

    // A second pixel inside the border, and nothing moves.
    await destructive.hover();
    await expect.poll(() => style(destructive, 'box-shadow')).toMatch(/0px 0px 0px 1px inset/);
    expect(await size()).toEqual(resting);

    // Held down with the pointer moved away, it is pressed without a hover, as on a touch screen.
    await page.mouse.down();
    await page.mouse.move(0, 0);
    await settled(page);
    expect(await style(destructive, 'box-shadow')).toMatch(/0px 0px 0px 1px inset/);
    await page.mouse.up();
    await expect.poll(() => style(destructive, 'box-shadow')).not.toContain('inset');
  });
}

test('keeps the explicit choice', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await open(page);
  expect(await theme(page)).toBe('light');
  const lightCanvas = await style(page.locator('body'), 'background-color');

  await button(page, 'Dark').click();
  expect(await theme(page)).toBe('dark');
  expect(await style(page.locator('body'), 'background-color')).not.toBe(lightCanvas);

  await open(page);
  expect(await theme(page)).toBe('dark');
});

test('works by keyboard alone', async ({ page }) => {
  await open(page);
  const focused = () =>
    page.evaluate(() => {
      const element = document.activeElement;
      if (element === null || element === document.body) return null;
      const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(element);
      return {
        name: element.getAttribute('aria-label') ?? element.textContent,
        ring: `${outlineStyle} ${outlineWidth} ${outlineOffset}`,
      };
    });

  const controls = await page
    .locator('button:enabled, input:enabled, select:enabled, textarea:enabled, main a')
    .count();
  for (let step = 0; step < controls; step += 1) {
    await page.keyboard.press('Tab');
    // The ring fades in.
    await expect.poll(focused).toMatchObject({ ring: 'solid 2px 2px' });
  }

  for (const [trigger, role] of [
    ['Open menu', 'menu'],
    ['Open dialog', 'dialog'],
  ] as const) {
    await button(page, trigger).focus();
    await page.keyboard.press('Enter');
    const surface = page.getByRole(role);
    await expect(surface).toBeVisible();
    // Arrow keys in a menu, Tab in a dialog: focus stays inside and shows.
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press(role === 'menu' ? 'ArrowDown' : 'Tab');
      expect(await surface.evaluate((node) => node.contains(document.activeElement))).toBe(true);
      await expect.poll(focused).toMatchObject({ ring: 'solid 2px 2px' });
    }
    await page.keyboard.press('Escape');
    await expect(surface).toBeHidden();
    await expect(button(page, trigger)).toBeFocused();
  }
});

for (const motion of ['reduce', 'no-preference'] as const) {
  test(`moves nothing with reduced motion only: ${motion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await open(page);
    const still = motion === 'reduce';

    const press = button(page, 'primary md');
    expect(await style(press, 'transition-property')).toContain(still ? 'opacity' : 'scale');
    expect(await style(press, 'transition-duration')).toBe(still ? '0.12s' : '0.14s');
    await press.hover();
    await page.mouse.down();
    await expect.poll(() => style(press, 'scale')).toBe(still ? 'none' : '0.98');
    await page.mouse.up();

    const spinner = page.getByRole('status', { name: 'Loading' });
    expect(await style(spinner, 'animation-name')).toBe(still ? 'none' : 'spin');

    await button(page, 'Open dialog').click();
    expect(await style(page.getByRole('dialog'), 'animation-name')).toBe(still ? 'none' : 'enter');
  });
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('fits a phone', async ({ page }) => {
    await open(page);
    const atLeast44 = async (targets: Locator) => {
      await settled(page);
      for (const target of await targets.all()) {
        const box = await target.boundingBox();
        expect(Math.round(box?.height ?? 0), await target.innerText()).toBeGreaterThanOrEqual(44);
      }
    };
    await atLeast44(
      page.locator(
        'button:visible, input:visible, select:visible, textarea:visible, main a:visible',
      ),
    );
    // The two largest sizes are one level smaller.
    expect(await style(page.getByText('Display extra large'), 'font-size')).toBe('48px');
    expect(await style(page.getByText('Display large', { exact: true }), 'font-size')).toBe('36px');
    expect(await style(page.getByLabel('Email'), 'font-size')).toBe('16px');

    await button(page, 'Success toast').click();
    const toast = page.locator('[data-sonner-toast]').first();
    await expect(toast).toBeVisible();
    await expect.poll(async () => (await toast.boundingBox())?.y).toBeLessThan(200);

    await button(page, 'Open menu').click();
    await atLeast44(page.getByRole('menuitem'));
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();

    await button(page, 'Open dialog').click();
    const sheet = page.getByRole('dialog');
    await expect.poll(async () => Math.round((await sheet.boundingBox())?.y ?? 0)).toBe(101);
    expect(await sheet.boundingBox()).toMatchObject({ x: 0, width: 390 });
    expect(await style(sheet, 'border-top-left-radius')).toBe('20px');
    await atLeast44(sheet.locator('button, input'));

    const handle = sheet.locator('[data-drag-handle]');
    const drag = async (distance: number) => {
      const box = await handle.boundingBox();
      const x = (box?.x ?? 0) + 100;
      const y = (box?.y ?? 0) + 10;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + distance, { steps: 5 });
      // Under the finger at once: no transition to lag behind it.
      expect(Math.round((await sheet.boundingBox())?.y ?? 0)).toBe(101 + distance);
      await page.mouse.up();
    };
    await drag(60);
    await expect(sheet).toBeVisible();
    await expect.poll(async () => Math.round((await sheet.boundingBox())?.y ?? 0)).toBe(101);
    await drag(200);
    await expect(sheet).toBeHidden();
  });
});

for (const scheme of ['dark', 'light'] as const) {
  test(`shows its own error page when a page fails: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const { violations, problems } = await watch(page);
    await page.goto(`${designPage()}?fail=1`, { waitUntil: 'networkidle' });

    const heading = page.getByRole('heading', { name: 'Something went wrong' });
    await expect(heading).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(button(page, 'Try again')).toBeVisible();
    expect(await style(heading, 'font-size')).toBe('36px');
    await expect.poll(() => theme(page)).toBe(scheme);
    expect(violations).toEqual([]);
    expect(problems.filter((text) => text.includes('Content Security Policy'))).toEqual([]);
    await expectNoAxeViolation(page);
  });
}

for (const scheme of ['dark', 'light'] as const) {
  test(`has the theme and the policy right after trying again: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const { violations } = await watch(page);
    const failing = `${designPage()}?fail=1`;
    await page.goto(failing, { waitUntil: 'networkidle' });
    await expect(button(page, 'Try again')).toBeVisible();

    // The failure has passed: the next load of the same address gets a healthy document.
    await page.route(failing, async (route) => {
      if (route.request().resourceType() !== 'document') return route.fallback();
      await route.fulfill({ response: await route.fetch({ url: designPage() }) });
    });
    await button(page, 'Try again').click();
    await expect(button(page, 'Open dialog')).toBeVisible();
    await takenOver(page);
    expect(await theme(page)).toBe(scheme);

    await button(page, 'Open dialog').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    expect(await style(page.locator('body'), 'overflow')).toContain('hidden');
    expect(violations).toEqual([]);
  });

  test(`shows its own 404 page: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const { violations } = await watch(page);
    await page.goto(`${webOrigin()}/no-such-page`, { waitUntil: 'networkidle' });

    const heading = page.getByRole('heading', { name: 'Page not found' });
    await expect(heading).toBeFocused();
    expect(await style(heading, 'font-size')).toBe('36px');
    await expect(page.getByRole('link', { name: 'Go to the start page' })).toHaveAttribute(
      'href',
      '/',
    );
    expect(violations).toEqual([]);
    await expectNoAxeViolation(page);
  });
}

for (const [device, viewport] of [
  ['desktop', { width: 1000, height: 200 }],
  ['phone', { width: 390, height: 260 }],
] as const) {
  for (const [content, opener] of [
    ['a control', 'Open dialog'],
    ['text only', 'Open long dialog'],
  ] as const) {
    test(`keeps the title and Close above the content of a tall dialog: ${content}, ${device}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await open(page);
      await button(page, opener).click();
      await settled(page);
      const dialog = page.getByRole('dialog');
      const title = dialog.getByRole('heading');
      const last = content === 'text only' ? dialog.locator('p').last() : button(page, 'Save');
      await expect(last).not.toBeInViewport({ ratio: 1 });
      const [titleBefore, closeBefore] = [
        await title.boundingBox(),
        await button(page, 'Close').boundingBox(),
      ];
      // By keyboard alone, from where the focus is after opening.
      if (content === 'text only') await page.keyboard.press('End');
      else for (const key of ['Tab', 'Tab']) await page.keyboard.press(key);
      await expect(last).toBeInViewport({ ratio: 1 });
      await settled(page);
      expect(await title.boundingBox()).toEqual(titleBefore);
      expect(await button(page, 'Close').boundingBox()).toEqual(closeBefore);
      // What scrolls ends below Close.
      const top = await last.evaluate((element) => {
        let parent = element.parentElement;
        while (parent !== null && getComputedStyle(parent).overflowY !== 'auto') {
          parent = parent.parentElement;
        }
        return parent?.getBoundingClientRect().top ?? 0;
      });
      expect(top).toBeGreaterThanOrEqual((closeBefore?.y ?? 0) + (closeBefore?.height ?? 0));
      await expectNoAxeViolation(page, '[role="dialog"]');
    });
  }
}

test.describe('in a low window', () => {
  test.use({ viewport: { width: 1000, height: 150 } });

  test('keeps a tall dialog and menu inside it', async ({ page }) => {
    await open(page);
    const inside = async (surface: Locator) => {
      await settled(page);
      const box = await surface.boundingBox();
      expect(box?.y).toBeGreaterThanOrEqual(0);
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(150);
    };
    const reachable = async (target: Locator) => {
      await target.scrollIntoViewIfNeeded();
      await expect(target).toBeInViewport();
    };

    await button(page, 'Open menu').click();
    await inside(page.getByRole('menu'));
    await reachable(page.getByRole('menuitem', { name: 'Delete' }));
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();

    await button(page, 'Open dialog').click();
    const dialog = page.getByRole('dialog');
    await inside(dialog);
    await reachable(dialog.getByRole('button', { name: 'Save' }));
    await expect(button(page, 'Close')).toBeInViewport();
  });
});
