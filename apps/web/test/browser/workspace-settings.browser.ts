// The settings of a workspace. Nothing is stood in for, except where a test says so.
import { expect, type Locator, type Page, test } from '@playwright/test';
import { expectAccessible } from './accessible';
import { accountMenu } from './account-menu';
import { clientAddress } from './accounts';
import { expectFingerSize } from './finger-size';
import { sessionOf } from './google-stand-in';
import {
  addToWorkspace,
  button,
  changes,
  comeBack,
  comeBackAndRead,
  createCard,
  deactivateInWorkspace,
  heading,
  holdAnswer,
  insertedWorkspace,
  insertMembers,
  link,
  main,
  openAs,
  received,
  refuse,
  setAccess,
  setReviewer,
  setStatusName,
  setWorkspace,
} from './organizations';
import { team } from './workspace-team';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': clientAddress() });
});

const details = (page: Page) =>
  main(page)
    .locator('form')
    .filter({ has: page.getByRole('combobox', { name: 'Time zone' }) });
const statuses = (page: Page) => main(page).getByRole('region', { name: 'Status names' });
const review = (page: Page) => main(page).getByRole('region', { name: 'Review' });
const name = (page: Page) => details(page).getByLabel('Name', { exact: true });
const description = (page: Page) => details(page).getByLabel('Description (optional)');
const zone = (page: Page) => page.getByRole('combobox', { name: 'Time zone' });
const toggle = (page: Page) => page.getByRole('switch', { name: 'Required review' });
const status = (page: Page, meaning: string) => statuses(page).getByLabel(meaning, { exact: true });
const saveOf = (form: Locator) => form.getByRole('button', { name: 'Save changes' });
const said = (part: Locator, text: string) =>
  expect(part.getByRole('status').filter({ hasText: text })).toBeVisible();
const note = (page: Page) => main(page).getByText('This workspace has no eligible reviewer now.');

const SAVED = 'Your changes are saved.';
const UNCHANGED = 'There are no changes to save.';
const LOCKED = 'This can no longer be changed, because a card has been created in this workspace.';
const api = (workspace: string) => `**/api/workspaces/${workspace}`;

/** Saves with the button of `form`, and returns what was sent. */
async function save(page: Page, form: Locator): Promise<unknown> {
  const sent = page.waitForRequest((request) => request.method() === 'PATCH');
  await saveOf(form).click();
  return (await sent).postDataJSON() as unknown;
}

/** The workspace of `team()`, open for its owner. */
async function opened(page: Page, settings: Parameters<typeof setWorkspace>[1] = {}) {
  const people = await team();
  await setWorkspace(people.workspace, settings);
  await openAs(page, people.wanda, `${people.address}/settings`);
  await expect(zone(page)).toBeVisible();
  return people;
}

test('changes the name, the description and the time zone', async ({ page }) => {
  await opened(page, { timezone: 'UTC' });
  await name(page).fill('  Studio ');
  await description(page).fill('Draws things.');
  await zone(page).selectOption('Europe/Berlin');
  expect(await save(page, details(page))).toEqual({
    name: 'Studio',
    description: 'Draws things.',
    timezone: 'Europe/Berlin',
  });
  await said(details(page), SAVED);
  await expect(name(page)).toHaveValue('Studio');
  await expect(heading(page, 'Studio')).toBeVisible();
  await page.reload();
  await expect(name(page)).toHaveValue('Studio');
  await expect(description(page)).toHaveValue('Draws things.');
  await expect(zone(page)).toHaveValue('Europe/Berlin');
});

test('shows the settings as text to who cannot change them', async ({ page }) => {
  const { olivia, wanda, mia, organization, workspace, address } = await team();
  await setWorkspace(workspace, {
    description: 'Draws things.',
    timezone: 'Europe/Berlin',
    reviewRequired: true,
  });
  await setStatusName(workspace, 'DONE', 'Shipped');
  const pending = await insertedWorkspace(organization, undefined, 'Waiting');
  // What differs from the other workspaces, so that no default can pass for a stored value.
  const own = [
    'Draws things.',
    'Required: a card is done only after an eligible reviewer approves it.',
    'Shipped',
  ] as const;
  const plain = ['No description.', 'Not required.', 'Done'] as const;
  const expectText = async (
    path: string,
    title: string,
    texts: readonly [string, string, string] = own,
  ) => {
    await openAs(page, reader, path);
    await expect(heading(page, title)).toBeVisible();
    await link(page, 'Settings').click();
    await expect(main(page)).toContainText('Europe/Berlin');
    await expect(statuses(page).getByRole('definition')).toHaveCount(6);
    const [about, policy, done] = texts;
    await expect(main(page).getByText(about, { exact: true })).toBeVisible();
    await expect(review(page)).toContainText(policy);
    await expect(statuses(page).getByRole('definition').nth(4)).toHaveText(done);
    for (const role of ['textbox', 'combobox', 'switch'] as const) {
      await expect(main(page).getByRole(role)).toHaveCount(0);
    }
    await expect(button(page, 'Save changes')).toHaveCount(0);
  };
  await setWorkspace(pending, { timezone: 'Europe/Berlin', reviewRequired: false });
  let reader = mia;
  await expectText(address, 'Design');
  // An owner of the organization: without a role here, as a member, with a deactivated owner role,
  // and of a workspace that waits for its first owner.
  reader = olivia;
  await expectText(address, 'Design');
  await addToWorkspace(organization, workspace, olivia);
  await expectText(address, 'Design');
  const second = await insertedWorkspace(organization, wanda, 'Build');
  await setWorkspace(second, { timezone: 'Europe/Berlin', reviewRequired: false });
  await addToWorkspace(organization, second, olivia, 'OWNER', 'DEACTIVATED');
  await expectText(`/workspaces/${second}`, 'Build', plain);
  await expectText(`/workspaces/${pending}`, 'Waiting', plain);
});

test('says that deadlines keep their moment', async ({ page }) => {
  await opened(page);
  await expect(zone(page)).toHaveAccessibleDescription(/every deadline keeps its moment/);
});

// Only another client can have stored a zone that the browser has never heard of.
test('keeps a stored time zone this browser does not know', async ({ page }) => {
  await opened(page, { timezone: 'America/Future' });
  await expect(zone(page)).toHaveValue('America/Future');
  await name(page).fill('Studio');
  expect(await save(page, details(page))).toEqual({ name: 'Studio' });
  await said(details(page), SAVED);
  await expect(zone(page)).toHaveValue('America/Future');
});

test('keeps the zone the API has named its own way', async ({ page }) => {
  await opened(page, { timezone: 'UTC' });
  // Chromium's list has only the other name of this zone.
  await zone(page).evaluate((select: HTMLSelectElement) => {
    if (![...select.options].some(({ value }) => value === 'Asia/Kolkata')) {
      select.add(new Option('Asia/Kolkata'));
    }
  });
  await zone(page).selectOption('Asia/Kolkata');
  await save(page, details(page));
  await said(details(page), SAVED);
  // What the API of this stack calls it.
  await expect(zone(page)).toHaveValue('Asia/Calcutta');
  await name(page).fill('Studio');
  expect(await save(page, details(page))).toEqual({ name: 'Studio' });
  await said(details(page), SAVED);
  await expect(zone(page)).toHaveValue('Asia/Calcutta');
  const requests = await received(async () => {
    await saveOf(details(page)).click();
    await said(details(page), UNCHANGED);
  });
  expect(changes(requests)).toEqual([]);
});

// The answer is stood in for: it names a zone the list does not hold yet, in any browser.
test('takes a zone that only the answer of a save names', async ({ page }) => {
  const { workspace } = await opened(page, { timezone: 'UTC' });
  await page.route(api(workspace), async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    await setWorkspace(workspace, { timezone: 'America/Future' });
    const json = (await response.json()) as { data: { timezone: string } };
    json.data.timezone = 'America/Future';
    await route.fulfill({ response, json });
  });
  await zone(page).selectOption('Europe/Berlin');
  await save(page, details(page));
  await said(details(page), SAVED);
  await expect(zone(page)).toHaveValue('America/Future');
  await page.unroute(api(workspace));
  await name(page).fill('Studio');
  expect(await save(page, details(page))).toEqual({ name: 'Studio' });
  await said(details(page), SAVED);
  await expect(zone(page)).toHaveValue('America/Future');
});

test('keeps a zone that another owner has changed', async ({ page }) => {
  const { workspace } = await opened(page, { timezone: 'America/Future' });
  // Also a name this browser does not know: the one before it stays offered.
  await setWorkspace(workspace, { timezone: 'America/Elsewhere' });
  await comeBack(page);
  await expect(zone(page)).toHaveValue('America/Elsewhere');
  await setWorkspace(workspace, { timezone: 'Europe/Berlin' });
  await comeBack(page);
  await expect(zone(page)).toHaveValue('Europe/Berlin');
  await name(page).fill('Studio');
  expect(await save(page, details(page))).toEqual({ name: 'Studio' });
  await said(details(page), SAVED);
  await page.reload();
  await expect(zone(page)).toHaveValue('Europe/Berlin');
});

test('switches the review policy until the first card', async ({ page, context }) => {
  const { wanda, mia, workspace } = await opened(page, { reviewRequired: false });
  await setReviewer(workspace, wanda, true);
  for (const on of [true, false, true]) {
    await toggle(page).click();
    await expect(toggle(page)).toBeChecked({ checked: on });
    await page.reload();
    await expect(toggle(page)).toBeChecked({ checked: on });
  }
  const track = toggle(page).locator(':scope > span').first();
  const color = () => track.evaluate((part) => getComputedStyle(part).backgroundColor);
  const enabled = await color();
  await createCard(context, workspace, mia, wanda);
  await page.reload();
  await expect(toggle(page)).toBeDisabled();
  await expect(toggle(page)).toBeChecked();
  // A locked switch looks locked, also while it is on.
  expect(await color()).not.toBe(enabled);
  await expect(toggle(page)).toHaveAccessibleDescription(`Review is required. ${LOCKED}`);
});

test('says why the policy is locked on a page opened earlier', async ({ page, context }) => {
  const { mia, workspace } = await opened(page, { reviewRequired: false });
  await createCard(context, workspace, mia);
  await toggle(page).click();
  const refusal = review(page).locator('[data-form-error]');
  await expect(refusal).toHaveText(`Nothing was changed. ${LOCKED}`);
  await expect(refusal).toBeFocused();
  await expect(toggle(page)).toBeDisabled();
  await expect(toggle(page)).not.toBeChecked();
  // The stored state, not what the refused click asked for.
  await expect(toggle(page)).toHaveAccessibleDescription(`Review is not required. ${LOCKED}`);
});

test('saves the name while the policy is locked', async ({ page, context }) => {
  const { wanda, mia, workspace } = await opened(page);
  await setReviewer(workspace, wanda, true);
  await createCard(context, workspace, mia, wanda);
  await page.reload();
  await expect(toggle(page)).toBeDisabled();
  await name(page).fill('Studio');
  expect(await save(page, details(page))).toEqual({ name: 'Studio' });
  await said(details(page), SAVED);
});

test('shows the stored value of the switch until the answer', async ({ page }) => {
  const { workspace } = await opened(page, { reviewRequired: false });
  const answer = await holdAnswer(page, api(workspace), 'PATCH');
  const requests = await received(async () => {
    await toggle(page).focus();
    await page.keyboard.press('Space');
    await answer.arrived;
    await expect(toggle(page)).not.toBeChecked();
    await expect(toggle(page)).toHaveAttribute('aria-busy', 'true');
    await page.keyboard.press('Space');
    await answer.release();
    await expect(toggle(page)).toBeChecked();
  });
  expect(changes(requests)).toEqual([`PATCH /workspaces/${workspace}`]);
  await expect(toggle(page)).toBeFocused();
});

test('says that no reviewer is eligible', async ({ page }) => {
  const { olivia, wanda, mia, organization, workspace, address } = await opened(page);
  await expect(note(page)).toBeVisible();
  await link(page, 'Choose a reviewer in Members').click();
  await expect(page).toHaveURL(new RegExp(`${address}/members$`));

  // Each of the two states takes the reviewer away.
  await setReviewer(workspace, mia, true);
  for (const deactivate of [
    () => deactivateInWorkspace(workspace, mia),
    async () => {
      await addToWorkspace(organization, workspace, olivia);
      await setReviewer(workspace, olivia, true);
      await setAccess(organization, olivia, 'DEACTIVATED');
    },
  ]) {
    await deactivate();
    await openAs(page, wanda, `${address}/settings`);
    await expect(note(page)).toBeVisible();
  }

  const readsThenNoNote = async (pages: number) => {
    const read = page.waitForResponse(
      (response) =>
        response.url().includes('/members?limit=100') &&
        (pages === 1 || response.url().includes('cursor=')),
    );
    await openAs(page, wanda, `${address}/settings`);
    await (await read).finished();
    await expect(toggle(page)).toBeChecked();
    await expect(note(page)).toHaveCount(0);
  };
  await setReviewer(workspace, wanda, true);
  await readsThenNoNote(1);

  // The only one stands on the second page of the list.
  await setReviewer(workspace, wanda, false);
  const people = await insertMembers(
    organization,
    Array.from({ length: 100 }, (_, index) => ({ name: `Person ${String(index)}` })),
  );
  for (const person of people) await addToWorkspace(organization, workspace, person);
  const last = people.at(-1);
  if (last === undefined) throw new Error('No member.');
  await setReviewer(workspace, last, true);
  await readsThenNoNote(2);

  await setReviewer(workspace, last, false);
  await setWorkspace(workspace, { reviewRequired: false });
  const requests = await received(async () => {
    await openAs(page, wanda, `${address}/settings`);
    await expect(toggle(page)).not.toBeChecked();
  });
  expect(requests).not.toContain(`GET /workspaces/${workspace}/members`);
  await expect(note(page)).toHaveCount(0);
});

// The failed read is stood in for.
test('says that it could not look for a reviewer', async ({ page }) => {
  const { wanda, workspace, address } = await team();
  const members = `**/api/workspaces/${workspace}/members?**`;
  await page.route(members, (route) => refuse(route, 500, 'INTERNAL_ERROR'));
  await openAs(page, wanda, `${address}/settings`);
  const could = main(page).getByText(
    'We could not check whether this workspace has an eligible reviewer.',
  );
  await expect(could).toBeVisible();
  await expect(note(page)).toHaveCount(0);
  await page.unroute(members);
  await button(page, 'Try again').click();
  await expect(note(page)).toBeVisible();
  await expect(could).toHaveCount(0);
});

// The failed reads are stood in for.
test('reads again with the "Try again" of the review all that failed', async ({ page }) => {
  const { wanda, workspace, address } = await team();
  const members = `**/api/workspaces/${workspace}/members?**`;
  await page.route(members, (route) => refuse(route, 429, 'RATE_LIMITED'));
  await openAs(page, wanda, `${address}/settings`);
  const ofReview = review(page).getByRole('button', { name: 'Try again' });
  await expect(ofReview).toBeVisible();
  await expect(zone(page)).toBeVisible();
  await page.route(api(workspace), (route) => refuse(route, 429, 'RATE_LIMITED'));
  await comeBackAndRead(page, api(workspace));
  // One above the page, of the workspace, and one of the reviewer.
  await expect(main(page).getByRole('alert')).toHaveCount(2);
  await page.unroute(api(workspace));
  await page.unroute(members);
  const requests = await received(async () => {
    await ofReview.click();
    await expect(main(page).getByRole('alert')).toHaveCount(0);
    await expect(note(page)).toBeVisible();
  });
  // Nothing that had not failed is read with them.
  expect(requests.sort()).toEqual([
    `GET /workspaces/${workspace}`,
    `GET /workspaces/${workspace}/members`,
  ]);
});

test('renames the statuses, and says what a new name leaves as it was', async ({ page }) => {
  await opened(page);
  await expect(statuses(page)).toContainText('A status keeps its meaning, whatever its name is.');
  for (const meaning of ['Awaiting Review', 'In Review']) {
    await expect(status(page, meaning)).toHaveAccessibleDescription(
      'Used only while review is required.',
    );
  }
  await expect(statuses(page).getByText('Used only while review is required.')).toHaveCount(2);
  // Two names change places, which only one request can do.
  await status(page, 'To Do').fill('In_Progress');
  await status(page, 'In Progress').fill('To_Do');
  await status(page, 'Done').fill(' Shipped ');
  expect(await save(page, statuses(page))).toEqual({
    labels: { TO_DO: 'In_Progress', IN_PROGRESS: 'To_Do', DONE: 'Shipped' },
  });
  await said(statuses(page), SAVED);
  await page.reload();
  await expect(status(page, 'To Do')).toHaveValue('In_Progress');
  await expect(status(page, 'In Progress')).toHaveValue('To_Do');
  await expect(status(page, 'Done')).toHaveValue('Shipped');
});

test('says that two names are equal', async ({ page }) => {
  await opened(page);
  await status(page, 'To Do').fill('done');
  await saveOf(statuses(page)).click();
  const refusal = statuses(page).locator('[data-form-error]');
  await expect(refusal).toContainText('Two statuses cannot have the same name.');
  await expect(refusal).toBeFocused();
  await expect(status(page, 'To Do')).toHaveValue('done');
});

test('points at a refused status name, and sends nothing', async ({ page }) => {
  await opened(page);
  for (const value of ['  ', 'x'.repeat(41)]) {
    await status(page, 'To Do').fill(value);
    const requests = await received(async () => {
      await saveOf(statuses(page)).click();
      await expect(status(page, 'To Do')).toHaveAttribute('aria-invalid', 'true');
      await expect(status(page, 'To Do')).toBeFocused();
    });
    expect(changes(requests)).toEqual([]);
    await expect(statuses(page)).toContainText('Enter a name of at most 40 characters.');
  }
});

test('keeps what another owner has changed', async ({ page }) => {
  const { workspace } = await opened(page, { timezone: 'UTC' });
  await zone(page).selectOption('Europe/Berlin');
  await status(page, 'Done').fill('Shipped');
  await setWorkspace(workspace, { name: 'Studio' });
  await setStatusName(workspace, 'TO_DO', 'Later');
  await comeBack(page);
  await expect(name(page)).toHaveValue('Studio');
  await expect(status(page, 'To Do')).toHaveValue('Later');
  await expect(zone(page)).toHaveValue('Europe/Berlin');
  // Changed again, after the page has read them: the fields that were not touched are not sent.
  await setWorkspace(workspace, { name: 'Lab' });
  await setStatusName(workspace, 'CANCELLED', 'Dropped');
  expect(await save(page, details(page))).toEqual({ timezone: 'Europe/Berlin' });
  await said(details(page), SAVED);
  expect(await save(page, statuses(page))).toEqual({ labels: { DONE: 'Shipped' } });
  await said(statuses(page), SAVED);
  await expect(name(page)).toHaveValue('Lab');
  await expect(status(page, 'Cancelled')).toHaveValue('Dropped');
});

test('keeps what is typed in another section', async ({ page }) => {
  await opened(page, { reviewRequired: false });
  await status(page, 'Done').fill('Shipped');
  await name(page).fill('Studio');
  await save(page, details(page));
  await said(details(page), SAVED);
  await expect(status(page, 'Done')).toHaveValue('Shipped');
  await description(page).fill('Typed meanwhile');
  await toggle(page).click();
  await expect(toggle(page)).toBeChecked();
  await expect(description(page)).toHaveValue('Typed meanwhile');
  await expect(status(page, 'Done')).toHaveValue('Shipped');
});

/** No later read of the workspace arrives, so that what an answer wrote stays on the page. */
async function holdReads(page: Page, workspace: string): Promise<void> {
  await page.route(api(workspace), async (route) => {
    if (route.request().method() !== 'GET') await route.fallback();
  });
}

test('keeps the switch when the answer of an earlier save comes late', async ({ page }) => {
  const { workspace } = await opened(page, { reviewRequired: false });
  const answer = await holdAnswer(page, api(workspace), 'PATCH');
  await name(page).fill('Studio');
  await saveOf(details(page)).click();
  await answer.arrived;
  await toggle(page).click();
  await expect(toggle(page)).toBeChecked();
  await holdReads(page, workspace);
  await answer.release();
  await said(details(page), SAVED);
  await expect(toggle(page)).toBeChecked();
});

test('keeps the name when the answer of the switch comes late', async ({ page }) => {
  const { workspace } = await opened(page, { reviewRequired: false });
  const answer = await holdAnswer(page, api(workspace), 'PATCH');
  await toggle(page).click();
  await answer.arrived;
  await name(page).fill('Studio');
  await save(page, details(page));
  await said(details(page), SAVED);
  await expect(heading(page, 'Studio')).toBeVisible();
  await holdReads(page, workspace);
  await answer.release();
  await expect(toggle(page)).toHaveAttribute('aria-busy', 'false');
  await expect(heading(page, 'Studio')).toBeVisible();
  await expect(name(page)).toHaveValue('Studio');
});

// The 500 is stood in for, after the test has moved the focus.
test('shows a failed save where the person is, and pulls nobody back', async ({ page }) => {
  const { workspace } = await opened(page);
  const refusal = details(page).locator('[data-form-error]');
  const fails = async (meanwhile: () => Promise<void>) => {
    const released = Promise.withResolvers<undefined>();
    await page.route(api(workspace), async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback();
        return;
      }
      await released.promise;
      await refuse(route, 500, 'INTERNAL_ERROR');
    });
    await name(page).fill('Studio');
    await saveOf(details(page)).click();
    await expect(saveOf(details(page))).toHaveAttribute('aria-busy', 'true');
    await meanwhile();
    released.resolve(undefined);
    await expect(refusal).toBeVisible();
    await expect(saveOf(details(page))).not.toHaveAttribute('aria-busy');
    await page.unroute(api(workspace));
  };

  await fails(() => Promise.resolve());
  await expect(refusal).toBeFocused();
  await fails(async () => {
    await page.evaluate(() => {
      (document.activeElement as HTMLElement).blur();
    });
  });
  await expect(refusal).toBeFocused();
  await fails(async () => {
    await status(page, 'Done').focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Ship');
  });
  await expect(status(page, 'Done')).toBeFocused();
  await page.keyboard.type('ped');
  await expect(status(page, 'Done')).toHaveValue('Shipped');
});

// The 500 is stood in for, after the test has moved the focus.
test('pulls nobody back when the switch is refused late', async ({ page }) => {
  const { workspace } = await opened(page);
  const released = Promise.withResolvers<undefined>();
  await page.route(api(workspace), async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback();
      return;
    }
    await released.promise;
    await refuse(route, 500, 'INTERNAL_ERROR');
  });
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-busy', 'true');
  await status(page, 'Done').focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Ship');
  released.resolve(undefined);
  await expect(review(page).locator('[data-form-error]')).toBeVisible();
  await expect(status(page, 'Done')).toBeFocused();
  await page.keyboard.type('ped');
  await expect(status(page, 'Done')).toHaveValue('Shipped');
});

// The 500 is stood in for.
test('says that it may be saved, when the answer does not tell', async ({ page }) => {
  const { workspace } = await opened(page, { reviewRequired: false });
  await page.route(`**/api/workspaces/${workspace}{,/status-labels}`, (route) =>
    route.request().method() === 'PATCH' ? refuse(route, 500, 'INTERNAL_ERROR') : route.fallback(),
  );
  await name(page).fill('Studio');
  await saveOf(details(page)).click();
  await expect(details(page)).toContainText(
    'We could not find out whether your changes were saved.',
  );
  await status(page, 'Done').fill('Shipped');
  await saveOf(statuses(page)).click();
  await expect(statuses(page)).toContainText('We could not find out whether the names were saved.');
  await toggle(page).click();
  await expect(review(page)).toContainText(
    'We could not find out whether this was changed. Check the switch before you try again.',
  );
  await expect(review(page).locator('[data-form-error]')).toBeFocused();
});

test('sends nothing for somebody else', async ({ page, context }) => {
  const { wanda, mia, address } = await team();
  for (const change of [
    async () => {
      await name(page).fill('Studio');
      return () => saveOf(details(page)).click();
    },
    async () => {
      await status(page, 'Done').fill('Shipped');
      return () => saveOf(statuses(page)).click();
    },
    () => Promise.resolve(() => toggle(page).click()),
  ]) {
    await openAs(page, wanda, `${address}/settings`);
    const send = await change();
    await expect(toggle(page)).toBeVisible();
    await sessionOf(context, mia);
    const requests = await received(async () => {
      await send();
      await expect(accountMenu(page)).toHaveAccessibleName('Account menu, MM');
      await expect(toggle(page)).toHaveCount(0);
    });
    expect(changes(requests)).toEqual([]);
  }
});

for (const scheme of ['light', 'dark'] as const) {
  test(`is accessible, by keyboard and on a phone: ${scheme}`, async ({ page }) => {
    const { wanda, mia, address, workspace } = await team();
    await page.emulateMedia({ colorScheme: scheme });
    // The longest name, without a place to break.
    await setStatusName(workspace, 'DONE', 'W'.repeat(40));
    await setWorkspace(workspace, { name: 'W'.repeat(100) });
    const wide = { width: 1280, height: 800 };
    const phone = { width: 390, height: 844 };
    for (const person of [wanda, mia]) {
      await openAs(page, person, `${address}/settings`);
      await expect(statuses(page)).toBeVisible();
      for (const size of [wide, phone]) {
        await page.setViewportSize(size);
        await expectAccessible(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
      }
    }
    await openAs(page, wanda, `${address}/settings`);
    for (const target of [
      toggle(page),
      zone(page),
      link(page, 'Choose a reviewer in Members'),
      saveOf(details(page)),
      saveOf(statuses(page)),
    ]) {
      await expectFingerSize(target);
    }
    await zone(page).focus();
    await page.keyboard.press('Tab');
    await expect(saveOf(details(page))).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(toggle(page)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(toggle(page)).not.toBeChecked();
    await expect(toggle(page)).toBeFocused();
    // The colors of a switch that is off.
    await expectAccessible(page);
  });
}
