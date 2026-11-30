// Reads what Mailpit received, through its HTTP API. Jest workers share one Mailpit, so a test
// reads the messages of its own recipient only (a unique address per test) and this file sends
// GET requests only: it never deletes or marks a message.
//
// Mailpit stores a message before it answers the SMTP DATA command, so a message is readable
// as soon as the send that delivered it has returned; nothing here waits or polls.

export interface MailpitMessage {
  /** The Message-ID header, without angle brackets. */
  readonly messageId: string;
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  /** The decoded plain-text body. */
  readonly text: string;
  /** The HTML body; empty for a plain-text message. */
  readonly html: string;
  /** The message as Mailpit received it: every header, then the body. */
  readonly raw: string;
}

interface Address {
  readonly Address: string;
}

interface Summary {
  readonly ID: string;
  readonly Created: string;
  readonly To: readonly Address[] | null;
}

interface Detail {
  readonly MessageID: string;
  readonly From: Address;
  readonly To: readonly Address[];
  readonly Subject: string;
  readonly Text: string;
  readonly HTML: string;
}

/** Compose publishes Mailpit's HTTP API on this port of the loopback interface. */
function apiUrl(path: string): string {
  return `http://127.0.0.1:${process.env.MAILPIT_UI_PORT ?? '8025'}/api/v1${path}`;
}

async function request(path: string): Promise<Response> {
  const response = await fetch(apiUrl(path));
  if (!response.ok) {
    throw new Error(`Mailpit answered ${String(response.status)}: is the Compose stack up?`);
  }
  return response;
}

async function get<T>(path: string): Promise<T> {
  return (await (await request(path)).json()) as T;
}

/**
 * `smtpUrl` when it is plain SMTP to this machine, where Compose publishes Mailpit; an error
 * otherwise. A local .env can name a real provider, and no test may send through one.
 */
export function mailpitSmtpUrl(smtpUrl: string | undefined): string {
  const url = URL.parse(smtpUrl ?? '');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url?.hostname ?? '');
  if (smtpUrl === undefined || url?.protocol !== 'smtp:' || !local) {
    throw new Error('SMTP_URL must be the Compose Mailpit, smtp://127.0.0.1 (see .env.example).');
  }
  return smtpUrl;
}

/**
 * `items` by their `Created` time, oldest first. Mailpit drops the trailing zeros of the
 * fraction, so the texts do not sort like the times they stand for.
 */
export function oldestFirst<T extends { readonly Created: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => Date.parse(a.Created) - Date.parse(b.Created));
}

/** Every message Mailpit holds for exactly this recipient, oldest first. */
export async function messagesTo(recipient: string): Promise<MailpitMessage[]> {
  const query = encodeURIComponent(`to:"${recipient}"`);
  const { messages } = await get<{ messages: Summary[] }>(`/search?query=${query}&limit=50`);
  const wanted = recipient.toLowerCase();
  const own = oldestFirst(
    messages.filter((message) =>
      (message.To ?? []).some((to) => to.Address.toLowerCase() === wanted),
    ),
  );
  return Promise.all(
    own.map(async ({ ID }) => {
      const detail = await get<Detail>(`/message/${ID}`);
      const raw = await (await request(`/message/${ID}/raw`)).text();
      return {
        raw,
        messageId: detail.MessageID,
        from: detail.From.Address,
        to: detail.To.map((to) => to.Address),
        subject: detail.Subject,
        text: detail.Text,
        html: detail.HTML,
      };
    }),
  );
}
