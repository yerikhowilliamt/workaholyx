// Google for the browser tests: its script, its popup and what the API says about its tokens are
// written here. The API's own check of a token is proven by its tests. Nothing reaches Google: a
// request to any other host is stopped, and `leaks` names it.
import { type BrowserContext, expect, type Page, type Route } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import type { Account } from './accounts';
import { GOOGLE_CLIENT_ID, webOrigin } from './stack';

/** No ID token: only a text to look for in places where a token must never be. */
export const ID_TOKEN = 'fake-google-id-token-0123456789';

const GOOGLE = 'https://accounts.google.com/gsi/';

/**
 * Like the real script: a style element with the nonce of its own script element, a style sheet, a
 * frame and a request of its own origin, and a popup that answers through `window.opener`.
 */
function script(): void {
  interface Options {
    client_id: string;
    nonce?: string;
    callback: (answer: { credential: string }) => void;
  }
  let options: Options | undefined;
  let look: Record<string, string | number> | undefined;
  const style = document.createElement('style');
  style.setAttribute('nonce', document.currentScript?.nonce ?? '');
  style.textContent = '.fake-google{height:40px;display:block;color:#111;background:#fff}';
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = 'https://accounts.google.com/gsi/style';
  document.head.append(style, sheet);
  void fetch('https://accounts.google.com/gsi/status');
  window.addEventListener('message', ({ origin, data }) => {
    if (origin === 'https://accounts.google.com') options?.callback({ credential: data as string });
  });
  const id = {
    initialize: (given: Options) => (options = given),
    renderButton: (parent: HTMLElement, given: Record<string, string | number>) => {
      look = given;
      const frame = document.createElement('iframe');
      frame.src = 'https://accounts.google.com/gsi/button';
      frame.title = 'Google';
      frame.width = '40';
      frame.height = '20';
      const button = document.createElement('button');
      button.className = 'fake-google';
      button.textContent = `Google: ${String(given.text)}`;
      button.style.width = `${String(given.width)}px`;
      button.onclick = () => {
        window.open('https://accounts.google.com/gsi/select', 'google', 'width=400,height=500');
      };
      const whole = document.createElement('div');
      whole.append(button, frame);
      parent.append(whole);
    },
  };
  Object.assign(window, {
    google: { accounts: { id } },
    // For a test that needs an answer without the popup.
    fakeGoogle: {
      options: () => ({ ...options, button: look }),
      answer: (credential: string) => options?.callback({ credential }),
    },
  });
}

// Google's popup closes itself. This one leaves that to `choosePerson`: a page that is gone before
// the browser has finished the click fails the click.
const POPUP = `<!doctype html><html lang="en"><title>Choose an account</title>
<button onclick="opener.postMessage('${ID_TOKEN}', '*')">Person</button>`;

export interface Google {
  /** Requests to a host that is neither this machine nor Google's sign-in. */
  readonly leaks: string[];
  /** What was asked of Google, by path. */
  readonly asked: string[];
  /** The page each of those requests named as its referrer. */
  readonly referrers: (string | null)[];
}

/** Stands in for Google in this browser. The pages come from `googleWebOrigin()`. */
export async function withGoogle(
  context: BrowserContext,
  { scriptLoads = () => true }: { scriptLoads?: () => boolean } = {},
): Promise<Google> {
  const google: Google = { leaks: [], asked: [], referrers: [] };
  await context.route(
    (url) => url.hostname !== 'localhost',
    async (route) => {
      const url = route.request().url();
      if (!url.startsWith(GOOGLE)) {
        google.leaks.push(url);
        return route.abort();
      }
      const path = url.slice(GOOGLE.length).split('?')[0] ?? '';
      google.asked.push(path);
      google.referrers.push(await route.request().headerValue('referer'));
      const html = { contentType: 'text/html' };
      switch (path) {
        case 'client':
          if (!scriptLoads()) return route.abort();
          return route.fulfill({
            contentType: 'text/javascript',
            body: `(${script.toString()})()`,
          });
        case 'style':
          return route.fulfill({ contentType: 'text/css', body: '.fake-google{cursor:pointer}' });
        case 'select':
          return route.fulfill({ ...html, body: POPUP });
        case 'button':
          return route.fulfill({
            ...html,
            body: '<!doctype html><html lang="en"><title>Google</title><h1>G</h1>',
          });
        default:
          return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
      }
    },
  );
  return google;
}

export const googleButton = (page: Page) => page.getByRole('button', { name: /^Google: / });

/** Clicks Google's button and chooses the account in its popup. */
export async function chooseAccount(page: Page): Promise<void> {
  await choosePerson(await openPopup(page));
}

/** Clicks Google's button. */
export async function openPopup(page: Page): Promise<Page> {
  const popup = page.waitForEvent('popup');
  await googleButton(page).click();
  return popup;
}

/** Chooses the account in Google's popup, which closes. */
export async function choosePerson(popup: Page): Promise<void> {
  await popup.getByRole('button', { name: 'Person' }).click();
  await popup.close();
}

/** Everything the page gave Google's script; a function shows as its type. */
export async function googleOptions(page: Page): Promise<Record<string, unknown>> {
  const options = await page.evaluate(() =>
    JSON.stringify(
      (window as unknown as { fakeGoogle: { options(): object } }).fakeGoogle.options(),
      (_key, value: unknown) => (typeof value === 'function' ? 'function' : value),
    ),
  );
  return JSON.parse(options) as Record<string, unknown>;
}

/** All that Google may be given; a new option is a decision, for example a sign-in by itself. */
export const expectedOptions = (text: string, nonce?: string) => ({
  client_id: GOOGLE_CLIENT_ID,
  callback: 'function',
  ...(nonce !== undefined && { nonce }),
  button: {
    type: 'standard',
    theme: 'outline',
    size: 'large',
    shape: 'pill',
    text,
    locale: 'en',
    width: 256,
  },
});

/** The document has nothing of Google: no script, and a policy that refuses its origin. */
export async function expectNoGoogle(page: Page): Promise<void> {
  const found = await page.evaluate(async () => {
    const refused = new Promise<string>((resolve) => {
      document.addEventListener('securitypolicyviolation', (event) => {
        resolve(event.effectiveDirective);
      });
    });
    const url = 'https://accounts.google.com/gsi/status';
    const answered = await fetch(url).then(
      () => 'answered',
      () => refused,
    );
    return { script: 'google' in window, answered };
  });
  expect(found).toEqual({ script: false, answered: 'connect-src' });
}

/** Nothing makes the page wider than the screen. */
export async function expectNoSideScroll(page: Page, width: number): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => [innerWidth, document.documentElement.scrollWidth]))
    .toEqual([width, width]);
}

/** Google's answer without its popup; twice at once when asked. */
export async function answer(page: Page, times = 1): Promise<void> {
  await page.evaluate(
    ([token, count]) => {
      const { fakeGoogle } = window as unknown as {
        fakeGoogle: { answer(credential: string): void };
      };
      for (let time = 0; time < count; time += 1) fakeGoogle.answer(token);
    },
    [ID_TOKEN, times] as const,
  );
}

/** A real session of `account`, as the API's answer to a token would start it. */
export async function sessionOf(context: BrowserContext, account: Account) {
  const response = await context.request.post(`${webOrigin()}/api/auth/login`, {
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin() },
    data: { email: account.email, password: account.password },
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as object;
}

/** Ends the session of this browser in the API, which leaves the old cookie in the browser. */
export async function endSession(context: BrowserContext): Promise<void> {
  const cookie = (await context.cookies()).map(({ name, value }) => `${name}=${value}`).join('; ');
  const response = await fetch(`${webOrigin()}/api/auth/logout`, {
    method: 'POST',
    headers: { [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION), Origin: webOrigin(), cookie },
  });
  expect(response.status).toBe(204);
}

export function refuse(route: Route, status: number, code: string): Promise<void> {
  const errors = [{ code, field: null, message: "the API's own text" }];
  return route.fulfill({
    status,
    ...(status === 429 && { headers: { 'Retry-After': '3600' } }),
    json: { data: null, errors, code, status },
  });
}
