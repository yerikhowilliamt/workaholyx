import { expect, type Locator, type Page } from '@playwright/test';

/** Shows only to a person who is signed in and verified: also the sign that such a page is there. */
export const accountMenu = (page: Page): Locator =>
  page.getByRole('button', { name: /^Account menu, / });

export async function openAccountMenu(page: Page): Promise<Locator> {
  // A click while the last menu still fades only closes it.
  await expect(page.getByRole('menu')).toHaveCount(0);
  await accountMenu(page).click();
  const menu = page.getByRole('menu', { name: 'Account menu' });
  await expect(menu).toBeVisible();
  return menu;
}

export async function signOut(page: Page): Promise<void> {
  await (await openAccountMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click();
}

/** Why a sign-out failed, below the navigation; resolves when the menu has faded. */
export async function expectSignOutError(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.getByRole('banner').getByRole('alert')).toHaveText(text);
  await expect(page.getByRole('menu')).toHaveCount(0);
}
