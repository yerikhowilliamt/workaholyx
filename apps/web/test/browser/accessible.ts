import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

/** Waits for the fades and zooms to end: a size or a contrast read halfway is not the page's. */
export async function settled(page: Page): Promise<void> {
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

const POPUP = '[data-radix-popper-content-wrapper]';

/** Radix puts an open menu or tooltip outside every landmark, so it is checked apart. */
export async function expectAccessible(page: Page): Promise<void> {
  await settled(page);
  const parts = [new AxeBuilder({ page }).exclude(POPUP)];
  if ((await page.locator(POPUP).count()) > 0) parts.push(new AxeBuilder({ page }).include(POPUP));
  for (const part of parts) {
    const { violations } = await part.analyze();
    expect(violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html ?? ''}`)).toEqual([]);
  }
}
