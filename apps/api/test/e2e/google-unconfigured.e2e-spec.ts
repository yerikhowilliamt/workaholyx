// Without GOOGLE_CLIENT_ID the three Google routes do not exist: 404 NOT_FOUND from the route
// guard, after the global checks (origin, address limit, session) and before the body is
// validated (the application parses every body first, so a body that is not JSON gets 400),
// with nothing created and no action line logged. The helper clears GOOGLE_CLIENT_ID whatever
// the environment holds.
import {
  api,
  cookie,
  expectError,
  fakeEmail,
  gmailAddress,
  googleIdToken,
  isRevoked,
  logged,
  logMark,
  OTHER_ORIGIN,
  setupAccountsApp,
  testDb,
  verifiedAccount,
} from '../support/accounts-app';

setupAccountsApp();

async function rows(): Promise<{ users: number; identities: number; tokens: number }> {
  const [row] = await testDb().prisma.$queryRaw<
    { users: number; identities: number; tokens: number }[]
  >`
    SELECT (SELECT count(*) FROM users)::int AS users,
           (SELECT count(*) FROM google_identities)::int AS identities,
           (SELECT count(*) FROM auth_tokens WHERE purpose = 'GOOGLE_LINK')::int AS tokens`;
  return row ?? { users: -1, identities: -1, tokens: -1 };
}

describe('the Google routes without GOOGLE_CLIENT_ID', () => {
  it('answer 404 NOT_FOUND to a valid request and create nothing', async () => {
    const { token } = await verifiedAccount();
    const before = await rows();
    const idToken = await googleIdToken({ email: gmailAddress() });
    const from = logMark();

    expectError(await api().post('/auth/google').send({ idToken }), 'NOT_FOUND', 404);
    expectError(
      await api().post('/me/google-link/start').set('Cookie', cookie(token)),
      'NOT_FOUND',
      404,
    );
    expectError(
      await api().post('/me/google-link').set('Cookie', cookie(token)).send({ idToken }),
      'NOT_FOUND',
      404,
    );

    expect(await rows()).toEqual(before);
    expect(await isRevoked(token)).toBe(false);
    for (const event of ['auth.google', 'auth.google.link-start', 'auth.google.link']) {
      expect(logged(event, from)).toEqual([]);
    }
  });

  it('answer 404 before the body is validated', async () => {
    const { token } = await verifiedAccount();
    expectError(await api().post('/auth/google').send({}), 'NOT_FOUND', 404);
    expectError(
      await api().post('/me/google-link').set('Cookie', cookie(token)).send({ extra: 1 }),
      'NOT_FOUND',
      404,
    );
  });

  it('answer 400 to a body that is not JSON: the application parses it before any guard', async () => {
    const response = await api()
      .post('/auth/google')
      .set('Content-Type', 'application/json')
      .send('{not json');
    expectError(response, 'VALIDATION_ERROR', 400);
  });

  it('keep the global checks first: another origin 403, no session 401', async () => {
    const idToken = await googleIdToken({ email: fakeEmail() });
    expectError(
      await api().post('/auth/google').set('Origin', OTHER_ORIGIN).send({ idToken }),
      'FORBIDDEN',
      403,
    );
    expectError(await api().post('/me/google-link/start'), 'UNAUTHENTICATED', 401);
    expectError(await api().post('/me/google-link').send({ idToken }), 'UNAUTHENTICATED', 401);
  });
});
