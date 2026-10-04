// B1.8 default-deny: every route the HTTP app registers is listed from the
// Express router itself (so a route added later is covered without editing
// this test) and called without a session. Only the routes marked @Public()
// answer anything but 401 UNAUTHENTICATED, and that list is exactly the one
// the micro-tasks name: health, registration, verification, login (B1.8),
// the two password-reset routes (B1.11) and Google sign-in (B1.12).
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import {
  type AuthTestApp,
  call,
  registeredRoutes,
  startAuthApp,
} from '../testing/http/auth-test-app.js';

let auth: AuthTestApp;

beforeAll(async () => {
  auth = await startAuthApp();
});

afterAll(async () => {
  await auth.close();
});

const PUBLIC_ROUTES = [
  'GET /health/live',
  'GET /health/ready',
  'POST /auth/google',
  'POST /auth/login',
  'POST /auth/password-reset/confirm',
  'POST /auth/password-reset/request',
  'POST /auth/register',
  'POST /auth/verify-email',
].sort();

describe('the global authentication guard', () => {
  it('lists every route of the app, including the authenticated ones', () => {
    const routes = registeredRoutes(auth.app);
    expect(routes).toEqual(
      expect.arrayContaining([
        ...PUBLIC_ROUTES,
        'GET /me',
        'POST /auth/logout',
        'POST /account/password/change',
        'POST /account/password',
        'POST /account/google-link/start',
        'POST /account/google-link/complete',
      ]),
    );
  });

  it('rejects an anonymous request on every route not marked public', async () => {
    const answeredAnonymously: string[] = [];
    for (const route of registeredRoutes(auth.app)) {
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
