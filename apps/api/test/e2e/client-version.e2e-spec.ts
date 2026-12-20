// The client compatibility guard through the real AppModule and the production HTTP setup
// (System Design §6.1, D-10). The minimum is raised to 2 for this spec, so version 1 is outdated.
// The refusal is checked over every route Express has registered, not a hand-written list, so a
// route added later is covered without editing this spec.
import { request as httpRequest } from 'node:http';
import { HttpAdapterHost } from '@nestjs/core';
import {
  CLIENT_VERSION_HEADER,
  ERROR_HTTP_STATUS,
  errorEnvelopeSchema,
  operationReceiptSchema,
  successEnvelopeSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { MINIMUM_CLIENT_VERSION } from '../../src/common/http/client-version.guard';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  api,
  appGet,
  appPort,
  as,
  fixtureClient,
  setupGovernanceApp,
  uniqueName,
  verifiedAccount,
} from '../support/governance-app';
import { ask, closeSockets, connectSocket } from '../support/sockets';

jest.setTimeout(120_000);

const MINIMUM = 2;
const OUTDATED = String(MINIMUM - 1);
// System Design §6.1: a client that is no longer supported still reconciles its unknown
// operations before it reloads, so this command stays open to it.
const RECONCILE = 'POST /operations/:operationId/reconcile';

setupGovernanceApp({ providers: [{ provide: MINIMUM_CLIENT_VERSION, useValue: MINIMUM }] });
afterEach(closeSockets);

interface Route {
  readonly method: string;
  readonly path: string;
}

interface ExpressLayer {
  readonly route?: { readonly path: unknown; readonly methods: Record<string, boolean> };
}

/** Every route the application registered, as Express holds it after the app started. */
function registeredRoutes(): Route[] {
  const express = appGet(HttpAdapterHost).httpAdapter.getInstance<{
    router: { stack: ExpressLayer[] };
  }>();
  return express.router.stack.flatMap(({ route }) => {
    if (route === undefined) return [];
    if (typeof route.path !== 'string') throw new Error('A route path that is not a string');
    const path = route.path;
    return Object.keys(route.methods).map((method) => ({ method: method.toUpperCase(), path }));
  });
}

/** The route's path with a fresh, unknown UUID in every parameter. */
function concrete(path: string): string {
  const filled = path.replace(/:[A-Za-z]+/g, () => uuidv7());
  // A wildcard or an optional segment would need a value of its own; none exists today.
  expect(filled).not.toMatch(/[:*{}]/);
  return filled;
}

function send(route: Route, version: string): Promise<Response> {
  const method = route.method.toLowerCase() as 'post' | 'put' | 'patch' | 'delete' | 'get';
  return api()[method](concrete(route.path)).set('X-Client-Version', version);
}

function expectOutdated(response: Response): void {
  expect(response.status).toBe(409);
  expect(errorEnvelopeSchema.parse(response.body)).toEqual({
    data: null,
    errors: [
      {
        code: 'CLIENT_OUTDATED',
        field: null,
        message:
          'This version of the app is no longer supported. Save or copy your draft, then reload.',
      },
    ],
    code: 'CLIENT_OUTDATED',
    status: ERROR_HTTP_STATUS.CLIENT_OUTDATED,
  });
  expect(response.get('Set-Cookie')).toBeUndefined();
}

const operationReceiptEnvelope = successEnvelopeSchema(operationReceiptSchema);

async function organizationsNamed(name: string): Promise<number> {
  const { rows } = await fixtureClient().query<{ count: string }>(
    'SELECT count(*) AS count FROM organizations WHERE name = $1',
    [name],
  );
  return Number(rows[0]?.count);
}

describe('the route list', () => {
  it('holds the routes of every module, so the checks below cannot pass on an empty list', () => {
    const keys = registeredRoutes().map(({ method, path }) => `${method} ${path}`);
    expect(keys).toEqual(
      expect.arrayContaining([
        'POST /auth/login',
        'POST /auth/logout',
        'GET /me',
        'POST /organizations',
        'POST /cards/:cardId/comments',
        RECONCILE,
      ]),
    );
    expect(
      registeredRoutes().every(({ method }) =>
        ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method),
      ),
    ).toBe(true);
  });
});

describe('an outdated client', () => {
  it('is refused on every mutating route, before the session, the validation and any lookup', async () => {
    const mutating = registeredRoutes().filter(
      ({ method, path }) => method !== 'GET' && `${method} ${path}` !== RECONCILE,
    );
    for (const route of mutating) {
      const response = await send(route, OUTDATED);
      // No session, no body and unknown IDs: any later check would answer 401, 400 or 404.
      expect({
        route,
        status: response.status,
        code: (response.body as { code?: unknown }).code,
      }).toEqual({ route, status: 409, code: 'CLIENT_OUTDATED' });
      expectOutdated(response);
    }
  });

  it('counts against the per-IP limit, which answers first once it is spent', async () => {
    // auth.password-reset.ip: 10 per hour; every test starts after every window has ended.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expectOutdated(await api().post('/auth/password-reset').set('X-Client-Version', OUTDATED));
    }
    const limited = await api().post('/auth/password-reset').set('X-Client-Version', OUTDATED);
    expect(limited.status).toBe(429);
    expect(errorEnvelopeSchema.parse(limited.body).code).toBe('RATE_LIMITED');
  });

  it('is refused when signed in, and the command does not run', async () => {
    const owner = await verifiedAccount();
    const name = uniqueName();
    expectOutdated(
      await as(owner.token).post('/organizations').set('X-Client-Version', OUTDATED).send({ name }),
    );
    expect(await organizationsNamed(name)).toBe(0);
  });

  it('is served on every read route, whatever the header holds', async () => {
    const reads = registeredRoutes().filter(({ method }) => method === 'GET');
    for (const route of reads) {
      for (const version of [OUTDATED, 'not-a-version']) {
        const response = await send(route, version);
        const body = response.body as { code?: unknown; errors?: { field?: unknown }[] | null };
        expect({ route, version, code: body.code }).not.toEqual({
          route,
          version,
          code: 'CLIENT_OUTDATED',
        });
        expect(
          body.errors?.some(({ field }) => field === `headers.${CLIENT_VERSION_HEADER}`) ?? false,
        ).toBe(false);
      }
    }
  });

  it('reads its own account and sends HEAD', async () => {
    const reader = await verifiedAccount();
    const me = await as(reader.token).get('/me').set('X-Client-Version', OUTDATED);
    expect(me.status).toBe(200);
    const head = await api().head('/me').set('X-Client-Version', OUTDATED);
    expect(head.status).toBe(401);
  });

  it.each([OUTDATED, 'not-a-version'])(
    'reconciles an operation with version %j, the header ignored',
    async (version) => {
      const caller = await verifiedAccount();
      const operationId = uuidv7();
      const response = await as(caller.token)
        .post(`/operations/${operationId}/reconcile`)
        .set('X-Client-Version', version);
      expect(response.status).toBe(200);
      expect(operationReceiptEnvelope.parse(response.body).data).toMatchObject({
        operationId,
        status: 'NOT_APPLIED',
      });
    },
  );

  it('still needs a session to reconcile', async () => {
    const response = await api()
      .post(`/operations/${uuidv7()}/reconcile`)
      .set('X-Client-Version', OUTDATED);
    expect(response.status).toBe(401);
    expect(errorEnvelopeSchema.parse(response.body).code).toBe('UNAUTHENTICATED');
  });

  it('opens a socket', async () => {
    const reader = await verifiedAccount();
    const socket = await connectSocket({
      token: reader.token,
      headers: { 'X-Client-Version': OUTDATED },
    });
    expect(socket.connected).toBe(true);
  });

  it('subscribes over long polling, whose messages are POST requests', async () => {
    const reader = await verifiedAccount();
    const socket = await connectSocket({
      token: reader.token,
      transport: 'polling',
      headers: { 'X-Client-Version': OUTDATED },
    });
    // An unknown board: any acknowledgement shows the POST reached the gateway.
    expect(await ask(socket, 'subscribe', { scope: 'board', id: uuidv7() })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
  });
});

describe('a current client', () => {
  it.each([
    ['without the header', undefined],
    ['at the minimum', String(MINIMUM)],
    ['above the minimum', String(MINIMUM + 1)],
  ])('runs the command %s', async (_case, version) => {
    const owner = await verifiedAccount();
    const name = uniqueName();
    const call = as(owner.token).post('/organizations');
    const response = await (
      version === undefined ? call : call.set('X-Client-Version', version)
    ).send({ name });
    expect(response.status).toBe(201);
    expect(await organizationsNamed(name)).toBe(1);
  });
});

describe('a header that is not a positive integer', () => {
  it.each(['', '0', '-1', '+2', '1.5', '02', '2e0', 'abc', '99999999999999999999'])(
    'answers 400 on the header for %j',
    async (version) => {
      const response = await api().post('/organizations').set('X-Client-Version', version);
      expect(response.status).toBe(400);
      expect(errorEnvelopeSchema.parse(response.body)).toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: [{ code: 'VALIDATION_ERROR', field: `headers.${CLIENT_VERSION_HEADER}` }],
      });
    },
  );

  it('answers 400 for a repeated header, which arrives joined', async () => {
    // Raw Node.js: supertest's types take an array only for Cookie.
    const { status, body } = await new Promise<{ status: number; body: unknown }>(
      (resolve, reject) => {
        const outgoing = httpRequest({
          host: '127.0.0.1',
          port: appPort(),
          method: 'POST',
          path: '/organizations',
        });
        outgoing.setHeader('X-Client-Version', [String(MINIMUM), String(MINIMUM)]);
        outgoing.on('error', reject);
        outgoing.on('response', (incoming) => {
          let text = '';
          incoming.setEncoding('utf8');
          incoming.on('data', (chunk: string) => (text += chunk));
          incoming.on('end', () => {
            resolve({ status: incoming.statusCode ?? 0, body: JSON.parse(text) });
          });
        });
        outgoing.end();
      },
    );
    expect(status).toBe(400);
    expect(errorEnvelopeSchema.parse(body)).toMatchObject({
      errors: [{ field: `headers.${CLIENT_VERSION_HEADER}` }],
    });
  });
});
