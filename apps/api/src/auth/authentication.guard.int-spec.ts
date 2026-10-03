// B1.8 default-deny: every route the HTTP app registers is listed from the
// Express router itself (so a route added later is covered without editing
// this test) and called without a session. Only the routes marked @Public()
// answer anything but 401 UNAUTHENTICATED, and that list is exactly the one
// the micro-task names: health, registration, verification and login.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { type AuthTestApp, call, startAuthApp } from '../testing/http/auth-test-app.js';

interface RouterLayer {
  route?: { path: string; methods: Record<string, boolean> };
}

let auth: AuthTestApp;

beforeAll(async () => {
  auth = await startAuthApp();
});

afterAll(async () => {
  await auth.close();
});

/**
 * Nest's catch-all that answers 404 for every method; it is not an
 * application route (the 404 test below covers it).
 */
const NOT_FOUND_HANDLER_PATH = '{/*splat}';

/** `METHOD /path` for every application route in the Express router. */
function registeredRoutes(): string[] {
  const express = auth.app.getHttpAdapter().getInstance() as { router: { stack: RouterLayer[] } };
  const routes: string[] = [];
  for (const layer of express.router.stack) {
    if (layer.route === undefined || layer.route.path === NOT_FOUND_HANDLER_PATH) continue;
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled && method !== '_all') routes.push(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }
  return routes.sort();
}

const PUBLIC_ROUTES = [
  'GET /health/live',
  'GET /health/ready',
  'POST /auth/login',
  'POST /auth/register',
  'POST /auth/verify-email',
].sort();

describe('the global authentication guard', () => {
  it('lists every route of the app, including the authenticated ones', () => {
    const routes = registeredRoutes();
    expect(routes).toEqual(
      expect.arrayContaining([...PUBLIC_ROUTES, 'GET /me', 'POST /auth/logout']),
    );
  });

  it('rejects an anonymous request on every route not marked public', async () => {
    const answeredAnonymously: string[] = [];
    for (const route of registeredRoutes()) {
      const [method, path] = route.split(' ') as ['GET' | 'POST', string];
      expect(path).not.toContain(':'); // no parameterized route yet; extend this test when one appears
      const response = await call(
        auth.baseUrl,
        method,
        path,
        method === 'POST' ? { body: {} } : {},
      );
      if (response.status === 401) {
        expect(response.body).toMatchObject({ code: 'UNAUTHENTICATED', details: [] });
      } else {
        answeredAnonymously.push(route);
      }
    }
    expect(answeredAnonymously).toEqual(PUBLIC_ROUTES);
  });

  it('rejects a cookie that is malformed, unknown or sent twice', async () => {
    const unknown = 'A'.repeat(43);
    for (const cookie of [unknown, `${unknown}; __Host-workaholyx_session=${unknown}`]) {
      const response = await call(auth.baseUrl, 'GET', '/me', { cookie });
      expect(response.status).toBe(401);
    }
  });

  it('keeps 404 for a path no route matches', async () => {
    const response = await call(auth.baseUrl, 'GET', '/no-such-route');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
  });
});
