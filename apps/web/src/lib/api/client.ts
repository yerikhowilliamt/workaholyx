/**
 * The only way to the API: a lint rule refuses `fetch` anywhere else in the web app.
 *
 *   const user = await request('GET', '/me', { schema: currentUserSchema });
 *   await request('POST', '/auth/logout');
 *
 * A list goes through `requestPage`, or through `useList` in a page.
 */
import {
  CLIENT_VERSION,
  CLIENT_VERSION_HEADER,
  errorEnvelopeSchema,
  paginatedEnvelopeSchema,
  SUCCESS_CODE,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import { observeServerDate } from '../server-clock';
import { currentGeneration } from '../session/generation';
import { ApiError } from './errors';
import { parseAnswer, type Schema } from './parse';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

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
  method: Method,
  path: `/${string}`,
  options: RequestOptions & { schema: T },
): Promise<T['_output']>;
export async function request(
  method: Method,
  path: `/${string}`,
  options?: RequestOptions,
): Promise<void>;
export async function request(
  method: Method,
  path: string,
  { schema, ...options }: RequestOptions & { schema?: Schema } = {},
): Promise<unknown> {
  const { data } = await send(method, path, options, successEnvelopeSchema(schema ?? noData));
  return schema === undefined ? undefined : data;
}

/** As `request`, but returns the `status` beside the `data`, for a route where 200 and 201 differ. */
export function requestAnswer<T extends Schema>(
  method: Method,
  path: `/${string}`,
  { schema, ...options }: RequestOptions & { schema: T },
) {
  return send(method, path, options, successEnvelopeSchema(schema));
}

/**
 * One page of a list, with the `meta` that says whether more follow. An answer whose `meta` is
 * missing or contradicts itself is a failure: the list would look complete.
 */
export function requestPage<T extends Schema>(
  path: `/${string}`,
  { schema, ...options }: Pick<RequestOptions, 'signal'> & { schema: T },
) {
  return send('GET', path, options, paginatedEnvelopeSchema(schema));
}

async function send<T extends Schema>(
  method: Method,
  path: string,
  { body: sent, signal: ownSignal }: RequestOptions,
  envelope: T,
): Promise<T['_output']> {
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
        ...(sent === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: sent === undefined ? null : JSON.stringify(sent),
      signal,
    });
    observeServerDate(response.headers.get('Date'));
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
    // A 204 has no body: it says what an envelope without data says.
    const body =
      status === 204 ? { data: null, errors: null, code: SUCCESS_CODE, status } : json(text);
    const answer = parseAnswer(envelope, body);
    if (!answer.success) throw new ApiError(status, { requestId, cause: answer.error });
    return answer.data;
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
