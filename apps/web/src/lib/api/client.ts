/**
 * The only way to the API: a lint rule refuses `fetch` anywhere else in the web app.
 *
 *   const user = await request('GET', '/me', { schema: currentUserSchema });
 *   await request('POST', '/auth/logout');
 */
import {
  CLIENT_VERSION,
  CLIENT_VERSION_HEADER,
  errorEnvelopeSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import { currentGeneration } from '../session/generation';
import { ApiError } from './errors';
import { parseAnswer, type Schema } from './parse';

interface RequestOptions {
  /** Sent as JSON. */
  body?: object;
  /** Cancels this request alone; the end of the generation always does. */
  signal?: AbortSignal;
}

/**
 * What the client tells the rest of the app about any answer: `unauthenticated`, the session has
 * ended; `outdated`, the API refuses this version of the web app.
 */
export const clientEvents = new EventTarget();

let outdated = false;

/** Once true, it stays true until the page is loaded again. */
export function isClientOutdated(): boolean {
  return outdated;
}

// The schema of `null`: what the envelope of a route that returns nothing holds.
const noData = errorEnvelopeSchema.shape.data;

/**
 * Sends a request and returns the `data` of its answer, checked against `schema`; without a
 * schema the route must return nothing.
 *
 * Throws an `ApiError` when it fails. When the generation it started in has ended, it throws the
 * abort reason (a `DOMException` named `AbortError`) and never returns the late answer. It
 * never repeats a request.
 */
export async function request<T extends Schema>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: `/${string}`,
  options: RequestOptions & { schema: T },
): Promise<T['_output']>;
export async function request(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: `/${string}`,
  options?: RequestOptions,
): Promise<void>;
export async function request(
  method: string,
  path: string,
  { body, signal: ownSignal, schema }: RequestOptions & { schema?: Schema } = {},
): Promise<unknown> {
  // The API refuses the changes of an outdated client, so they are not sent.
  // shortcut: also stops the reconcile route, which the API still answers; let it through when
  // the web app sends operation IDs.
  if (outdated && method !== 'GET') throw new ApiError(409, { code: 'CLIENT_OUTDATED' });

  const generation = currentGeneration().signal;
  const signal = ownSignal === undefined ? generation : AbortSignal.any([generation, ownSignal]);
  let response: Response;
  let text: string;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: {
        [CLIENT_VERSION_HEADER]: String(CLIENT_VERSION),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? null : JSON.stringify(body),
      signal,
    });
    text = await response.text();
  } catch (cause) {
    signal.throwIfAborted();
    throw new ApiError(null, { cause });
  }
  // The answer can have arrived in full just before the abort.
  signal.throwIfAborted();

  const { status } = response;
  const requestId = response.headers.get('X-Request-Id');
  if (response.ok) {
    if (status === 204 && schema === undefined) return undefined;
    const answer = parseAnswer(successEnvelopeSchema(schema ?? noData), json(text));
    if (!answer.success) throw new ApiError(status, { requestId, cause: answer.error });
    return schema === undefined ? undefined : answer.data.data;
  }

  // Not always the API's envelope: a proxy that cannot reach the API answers in plain text.
  const { data: refusal, error: cause } = parseAnswer(errorEnvelopeSchema, json(text));
  if (refusal?.code === 'CLIENT_OUTDATED') {
    outdated = true;
    clientEvents.dispatchEvent(new Event('outdated'));
  }
  // The code, not the status: a wrong password is a 401 too.
  if (refusal?.code === 'UNAUTHENTICATED') clientEvents.dispatchEvent(new Event('unauthenticated'));
  const retryAfter = Number.parseInt(response.headers.get('Retry-After') ?? '', 10);
  throw new ApiError(status, {
    ...refusal,
    retryAfter: Number.isNaN(retryAfter) ? null : retryAfter,
    requestId,
    cause,
  });
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
