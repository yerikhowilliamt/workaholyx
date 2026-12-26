// Accounts for the browser tests, made by direct calls to the API: only the test's own steps go
// through the browser. Every account is new, so tests share nothing.
import { randomBytes, randomInt } from 'node:crypto';
import { expect } from '@playwright/test';
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from '@workaholyx/contracts';
import { databaseUrl, runPrefix } from '../../../api/test/integration/global-setup';
import { messagesTo } from '../../../api/test/support/mailpit';
import { openSchemaSession } from '../../../api/test/support/schema';
import { apiUrl } from './stack';

export interface Account {
  readonly name: string;
  readonly email: string;
  readonly password: string;
}

/**
 * A client address no other test uses. The API limits registrations and sign-ins per address and
 * trusts X-Forwarded-For from the test stack, so the limits stay as they are and are not met.
 */
export function clientAddress(): string {
  return `10.${String(randomInt(256))}.${String(randomInt(256))}.${String(randomInt(1, 255))}`;
}

async function post(path: string, body: object, expectedStatus: number): Promise<void> {
  const response = await fetch(`${apiUrl()}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': clientAddress(),
      [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION),
    },
    body: JSON.stringify(body),
  });
  // The path and the status only: the body holds a password or a token.
  if (response.status !== expectedStatus) {
    throw new Error(`POST ${path} answered ${String(response.status)}`);
  }
}

/** Registers an account; its email address is not verified. */
export async function registeredAccount(name = 'Test User'): Promise<Account> {
  const account = {
    name,
    email: `web-${randomBytes(8).toString('hex')}@workaholyx.invalid`,
    password: `fake-password-${randomBytes(8).toString('hex')}`,
  };
  await post('/auth/register', account, 201);
  return account;
}

/** The newest emailed link to `path`, for example `/verify-email`, as the email holds it. */
export async function emailedLink(email: string, path: string): Promise<string> {
  let link: URL | undefined;
  await expect
    .poll(
      async () => {
        const texts = (await messagesTo(email)).map((message) => message.text);
        const links = texts
          .flatMap((text) => text.split(/\s+/))
          .filter((word) => URL.canParse(word));
        link = links.map((word) => new URL(word)).findLast((url) => url.pathname === path);
        return link !== undefined;
      },
      { message: `the email with the link to ${path}`, timeout: 15_000 },
    )
    .toBe(true);
  return link?.href ?? '';
}

/** The token of a link: what must never leave the page except in the request that uses it. */
export function tokenOf(link: string): string {
  return /[A-Za-z0-9_-]{43}$/.exec(link)?.[0] ?? '';
}

export async function emailedToken(email: string, path: string): Promise<string> {
  return tokenOf(await emailedLink(email, path));
}

/** Registers an account and verifies its address with the link the worker emailed. */
export async function verifiedAccount(name?: string): Promise<Account> {
  const account = await registeredAccount(name);
  const token = await emailedToken(account.email, '/verify-email');
  await post('/auth/email-verification/confirm', { token }, 204);
  return account;
}

/** One change to an account that no route of the API can make here. */
async function changeInDatabase(statement: string, values: string[]): Promise<void> {
  const database = await openSchemaSession({ url: databaseUrl(`${runPrefix()}_web`) });
  try {
    expect((await database.client.query(statement, values)).rowCount).toBe(1);
  } finally {
    await database.close();
  }
}

export async function removePassword({ email }: Account): Promise<void> {
  await changeInDatabase(
    `DELETE FROM password_credentials
      WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [email],
  );
}

/** Links a made-up Google account: a real link needs a token signed by Google. */
export async function linkGoogle({ email }: Account): Promise<void> {
  await changeInDatabase(
    `INSERT INTO google_identities (id, user_id, provider_subject)
      SELECT gen_random_uuid(), id, $2 FROM users WHERE email = $1`,
    [email, `fake-google-subject-${email}`],
  );
}
