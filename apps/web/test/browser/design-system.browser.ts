import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { plainWebOrigin, webOrigin } from './stack';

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
  await expect
    .poll(() => page.evaluate(() => Object.keys(document).some((key) => key.startsWith('__react'))))
    .toBe(true);
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
const style = (target: Locator, property: string) =>
  target.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** Waits for the fades and zooms to end: a size or a contrast read halfway is not the page's. */
async function settled(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .getAnimations()
            .filter((a) => a.playState === 'running' && a.effect?.getTiming().iterations === 1)
            .length,
      ),
    )
    .toBe(0);
}

async function expectNoAxeViolation(page: Page): Promise<void> {
  await settled(page);
  const { violations } = await new AxeBuilder({ page }).analyze();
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
  await save.click();
  await expect(save).toHaveAttribute('aria-busy', 'true');
  expect(await width()).toBe(before);

  const email = page.getByLabel('Email');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(email).toHaveAccessibleDescription('Enter an email address.');
  await expect(page.getByLabel('Name', { exact: true })).toHaveAccessibleDescription(
    'As your colleagues know you.',
  );
  await expect(page.getByLabel('Workspace')).toBeDisabled();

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
  // Firefox's note about how fast a page can scroll is not a problem of the page.
  expect(problems.filter((text) => !text.includes('scroll-linked positioning'))).toEqual([]);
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
      const { outlineStyle, outlineWidth } = getComputedStyle(element);
      return {
        name: element.getAttribute('aria-label') ?? element.textContent,
        ring: `${outlineStyle} ${outlineWidth}`,
      };
    });

  const controls = await page.locator('button:enabled, input:enabled').count();
  for (let step = 0; step < controls; step += 1) {
    await page.keyboard.press('Tab');
    // The ring fades in.
    await expect.poll(focused).toMatchObject({ ring: 'solid 2px' });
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
      await expect.poll(focused).toMatchObject({ ring: 'solid 2px' });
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
    await atLeast44(page.locator('button:visible, input:visible'));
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
    await expect(button(page, 'Try again')).toBeVisible();
    expect(await style(heading, 'font-size')).toBe('36px');
    await expect.poll(() => theme(page)).toBe(scheme);
    expect(violations).toEqual([]);
    expect(problems.filter((text) => text.includes('Content Security Policy'))).toEqual([]);
    await expectNoAxeViolation(page);
  });
}
