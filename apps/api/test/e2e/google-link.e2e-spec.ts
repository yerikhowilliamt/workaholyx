// Explicit Google linking through the real AppModule on real PostgreSQL, with ID tokens signed by
// a local key and verified against a local key set (no test reaches Google): the nonce is a
// GOOGLE_LINK token of the signed-in user, the link rotates the session, every refusal leaves the
// nonce, the session and the identities as they were, the lock order, two users linking one
// Google account, a link racing a sign-up, the limits, and no ID token, nonce or Google subject
// in any log line.
import { googleLinkStartSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import { errors } from 'jose';
import {
  accountState,
  api,
  bystander,
  cookie,
  expectDone,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectUser,
  extraSession,
  gmailAddress,
  googleIdToken,
  idleInTransactionPid,
  INFO,
  isRevoked,
  latestToken,
  liveSessions,
  lockWaiterPid,
  logged,
  logMark,
  NEW_PASSWORD,
  OTHER_ORIGIN,
  outcomes,
  PASSWORD,
  recordSecret,
  sessionTokenOf,
  setupAccountsApp,
  signIn,
  testDb,
  unknownToken,
  useBarrier,
  useFailingGoogleKeySet,
  useTransactionHooks,
  verifiedAccount,
  verifierOf,
  WARN,
  account,
  expireToken,
} from '../support/accounts-app';
import { waitUntilBlocked } from '../support/barrier';
import { fakeSubject, signGoogleIdToken, unsignedGoogleIdToken } from '../support/google-id-tokens';

setupAccountsApp({ google: true });

// The limit of this slice, written out here and not imported from the source.
const LINK_ACCOUNT_LIMIT = { limit: 20, windowSeconds: 3600 };

const startEnvelope = successEnvelopeSchema(googleLinkStartSchema);

function start(token?: string): ReturnType<ReturnType<typeof api>['post']> {
  const request = api().post('/me/google-link/start');
  return token === undefined ? request : request.set('Cookie', cookie(token));
}

function link(
  token: string | undefined,
  idToken: unknown,
): ReturnType<ReturnType<typeof api>['post']> {
  const request = api().post('/me/google-link').send({ idToken });
  return token === undefined ? request : request.set('Cookie', cookie(token));
}

/** Starts a linking attempt and returns its nonce. */
async function nonceOf(token: string): Promise<string> {
  const response = await start(token);
  expect(response.status).toBe(200);
  return recordSecret(startEnvelope.parse(response.body).data.nonce);
}

interface TokenRow {
  readonly userId: string;
  readonly purpose: string;
  readonly consumed: boolean;
  readonly lifetimeSeconds: number;
  readonly expiresAt: Date;
}

async function tokenOfNonce(nonce: string): Promise<TokenRow | undefined> {
  const [row] = await testDb().prisma.$queryRaw<TokenRow[]>`
    SELECT user_id AS "userId", purpose::text AS purpose, consumed_at IS NOT NULL AS consumed,
           extract(epoch FROM expires_at - created_at)::int AS "lifetimeSeconds",
           expires_at AS "expiresAt"
      FROM auth_tokens WHERE token_verifier = ${verifierOf(nonce)}`;
  return row;
}

async function linkTokensOf(userId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM auth_tokens
     WHERE user_id = ${userId}::uuid AND purpose = 'GOOGLE_LINK'::auth_token_purpose`;
  return row?.count ?? -1;
}

interface IdentityRow {
  readonly userId: string;
  readonly subject: string;
  readonly emailAtLink: string | null;
}

async function identitiesOf(userId: string): Promise<IdentityRow[]> {
  return testDb().prisma.$queryRaw<IdentityRow[]>`
    SELECT user_id AS "userId", provider_subject AS subject, email_at_link::text AS "emailAtLink"
      FROM google_identities WHERE user_id = ${userId}::uuid`;
}

async function identitiesWithSubject(sub: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM google_identities WHERE provider_subject = ${sub}`;
  return row?.count ?? -1;
}

async function verifiedAt(userId: string): Promise<Date | null> {
  const [row] = await testDb().prisma.$queryRaw<{ at: Date | null }[]>`
    SELECT email_verified_at AS at FROM users WHERE id = ${userId}::uuid`;
  if (row === undefined) throw new Error('No user row.');
  return row.at;
}

const meOf = (token: string): ReturnType<ReturnType<typeof api>['get']> =>
  api().get('/me').set('Cookie', cookie(token));

/** A verified password account linked to a Google account; `token` is the rotated session. */
async function linkedUser(
  sub = fakeSubject(),
): Promise<{ userId: string; email: string; token: string; sub: string }> {
  const { userId, email, token } = await verifiedAccount();
  const nonce = await nonceOf(token);
  const response = await link(token, await googleIdToken({ sub, email: gmailAddress(), nonce }));
  expectUser(response, 200);
  return { userId, email, token: sessionTokenOf(response), sub };
}

describe('POST /me/google-link/start', () => {
  it('issues a 10-minute GOOGLE_LINK token of the user and returns it as the nonce', async () => {
    const { userId, token } = await verifiedAccount();
    const from = logMark();

    const response = await start(token);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.get('Set-Cookie')).toBeUndefined();
    const body = startEnvelope.parse(response.body);
    expect(body).toMatchObject({ errors: null, code: 'OK', status: 200 });
    recordSecret(body.data.nonce);
    const row = await tokenOfNonce(body.data.nonce);
    expect(row).toMatchObject({
      userId,
      purpose: 'GOOGLE_LINK',
      consumed: false,
      lifetimeSeconds: 600,
    });
    expect(row?.expiresAt.toISOString()).toBe(body.data.expiresAt);
    // The nonce is never emailed.
    const [jobs] = await testDb().prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM jobs WHERE type = 'SEND_EMAIL'
         AND payload ->> 'authTokenId' IN (SELECT id::text FROM auth_tokens WHERE user_id = ${userId}::uuid
                                              AND purpose = 'GOOGLE_LINK'::auth_token_purpose)`;
    expect(jobs?.count).toBe(0);
    expect(outcomes('auth.google.link-start', from)).toEqual([
      { level: INFO, outcome: 'OK', userId },
    ]);
  });

  it('keeps earlier nonces usable: one per start, until each expires', async () => {
    const { userId, token } = await verifiedAccount();

    const first = await nonceOf(token);
    const second = await nonceOf(token);

    expect(second).not.toBe(first);
    expect(await linkTokensOf(userId)).toBe(2);
    expect((await tokenOfNonce(first))?.consumed).toBe(false);
  });

  it('answers 409 GOOGLE_ALREADY_LINKED for a linked account and issues no token', async () => {
    const { userId, token } = await linkedUser();
    const tokens = await linkTokensOf(userId);
    const from = logMark();

    expectError(await start(token), 'GOOGLE_ALREADY_LINKED', 409);

    expect(await linkTokensOf(userId)).toBe(tokens);
    expect(outcomes('auth.google.link-start', from)).toEqual([
      { level: WARN, outcome: 'GOOGLE_ALREADY_LINKED', userId },
    ]);
  });
});

describe('POST /me/google-link', () => {
  it('links the Google account, rotates the session and changes nothing else', async () => {
    const { userId, token, email } = await verifiedAccount();
    const other = await extraSession(userId);
    const { before, userId: otherUser } = await bystander();
    const verified = await verifiedAt(userId);
    const sub = fakeSubject();
    const googleEmail = gmailAddress();
    const nonce = await nonceOf(token);
    const from = logMark();

    const response = await link(token, await googleIdToken({ sub, email: googleEmail, nonce }));

    const user = expectUser(response, 200);
    expect(user).toMatchObject({ id: userId, email, hasPassword: true, googleLinked: true });
    const rotated = sessionTokenOf(response);
    expect(rotated).not.toBe(token);
    expect(await isRevoked(token)).toBe(true);
    expect((await meOf(token)).status).toBe(401);
    expect((await meOf(rotated)).status).toBe(200);
    // Only the presented session is replaced.
    expect(await isRevoked(other)).toBe(false);
    expect(await liveSessions(userId)).toBe(2);
    expect(await identitiesOf(userId)).toEqual([
      { userId, subject: sub, emailAtLink: googleEmail },
    ]);
    expect((await tokenOfNonce(nonce))?.consumed).toBe(true);
    expect(await verifiedAt(userId)).toEqual(verified);
    expect(outcomes('auth.google.link', from)).toEqual([{ level: INFO, outcome: 'OK', userId }]);
    expect(await accountState(otherUser)).toEqual(before);
  });

  it('stores no email at link when the token carries none, and the normalized one when it does', async () => {
    const first = await verifiedAccount();
    const noEmail = await googleIdToken({
      nonce: await nonceOf(first.token),
      omit: ['email', 'email_verified'],
    });
    expectUser(await link(first.token, noEmail), 200);
    expect(await identitiesOf(first.userId)).toMatchObject([{ emailAtLink: null }]);

    const second = await verifiedAccount();
    const local = `Upper.Case-${fakeSubject()}`;
    const email = recordSecret(`${local}@EXAMPLE.test`);
    await link(second.token, await googleIdToken({ nonce: await nonceOf(second.token), email }));
    expect(await identitiesOf(second.userId)).toMatchObject([
      { emailAtLink: `${local.toLowerCase()}@example.test` },
    ]);
  });

  it('keeps an email that Google reports for another address: a link never merges or renames', async () => {
    const { email, token } = await verifiedAccount();
    const nonce = await nonceOf(token);

    const response = await link(token, await googleIdToken({ nonce, email: gmailAddress() }));

    expect(expectUser(response, 200).email).toBe(email);
  });

  it('opens one account with Google and with the password (AC-31)', async () => {
    const { userId, email, sub } = await linkedUser();
    const byGoogle = await api()
      .post('/auth/google')
      .send({ idToken: await googleIdToken({ sub }) });
    const byPassword = await signIn(email, PASSWORD);

    expect(expectUser(byGoogle, 200).id).toBe(userId);
    expect(expectUser(byPassword, 200).id).toBe(userId);
  });

  it('answers 409 GOOGLE_ALREADY_LINKED for a linked account, and leaves the nonce and session', async () => {
    const { userId, token: first } = await verifiedAccount();
    const other = await verifiedAccount();
    // Two nonces issued before the account is linked; the first links it.
    const used = await nonceOf(first);
    const nonce = await nonceOf(first);
    const sub = fakeSubject();
    const linked = await link(first, await googleIdToken({ sub, nonce: used }));
    expectUser(linked, 200);
    const token = sessionTokenOf(linked);
    const from = logMark();

    const response = await link(token, await googleIdToken({ sub: fakeSubject(), nonce }));

    expectError(response, 'GOOGLE_ALREADY_LINKED', 409);
    expect((await tokenOfNonce(nonce))?.consumed).toBe(false);
    expect(await isRevoked(token)).toBe(false);
    expect(await identitiesOf(userId)).toMatchObject([{ subject: sub }]);
    expect(await identitiesOf(other.userId)).toEqual([]);
    expect(outcomes('auth.google.link', from)).toEqual([
      { level: WARN, outcome: 'GOOGLE_ALREADY_LINKED', userId },
    ]);
  });

  it('answers 409 GOOGLE_ACCOUNT_IN_USE for a Google account of another user, and leaves the nonce and session', async () => {
    const owner = await linkedUser();
    const { userId, token } = await verifiedAccount();
    const { before, userId: otherUser } = await bystander();
    const nonce = await nonceOf(token);
    const from = logMark();

    const response = await link(token, await googleIdToken({ sub: owner.sub, nonce }));

    expectError(response, 'GOOGLE_ACCOUNT_IN_USE', 409);
    expect((await tokenOfNonce(nonce))?.consumed).toBe(false);
    expect(await isRevoked(token)).toBe(false);
    expect(await identitiesOf(userId)).toEqual([]);
    expect(await identitiesOf(owner.userId)).toMatchObject([{ subject: owner.sub }]);
    expect(outcomes('auth.google.link', from)).toEqual([
      { level: WARN, outcome: 'GOOGLE_ACCOUNT_IN_USE', userId },
    ]);
    expect(await accountState(otherUser)).toEqual(before);
  });

  it.each([
    ['unknown', () => Promise.resolve(unknownToken())],
    ['malformed', () => Promise.resolve('not-a-nonce')],
    [
      'expired',
      async (token: string) => {
        const nonce = await nonceOf(token);
        await expireToken(nonce);
        return nonce;
      },
    ],
    [
      'consumed',
      async (token: string) => {
        const nonce = await nonceOf(token);
        await testDb().prisma.$executeRaw`
          UPDATE auth_tokens SET consumed_at = now() WHERE token_verifier = ${verifierOf(nonce)}`;
        return nonce;
      },
    ],
    [
      "another user's",
      async () => {
        const stranger = await verifiedAccount();
        return nonceOf(stranger.token);
      },
    ],
  ])(
    'answers 400 TOKEN_INVALID for a nonce that is %s, and changes nothing',
    async (_kind, makeNonce) => {
      const { userId, token } = await verifiedAccount();
      const { before, userId: otherUser } = await bystander();
      const nonce = recordSecret(await makeNonce(token));
      const from = logMark();

      const response = await link(token, await googleIdToken({ nonce }));

      expectError(response, 'TOKEN_INVALID', 400);
      expect(await identitiesOf(userId)).toEqual([]);
      expect(await isRevoked(token)).toBe(false);
      expect(outcomes('auth.google.link', from)).toEqual([
        { level: WARN, outcome: 'TOKEN_INVALID', userId },
      ]);
      expect(await accountState(otherUser)).toEqual(before);
      // The other user's nonce is still theirs and unused.
      if (_kind === "another user's") {
        expect((await tokenOfNonce(nonce))?.consumed).toBe(false);
      }
    },
  );

  it.each([
    ['a forged signature', (nonce: string) => signGoogleIdToken({ nonce }, 'forged')],
    ['an unknown key', (nonce: string) => signGoogleIdToken({ nonce }, 'unknown')],
    ['an expired token', (nonce: string) => signGoogleIdToken({ nonce, expiresIn: -1 })],
    ['another audience', (nonce: string) => signGoogleIdToken({ nonce, aud: 'other' })],
    ['alg none', (nonce: string) => Promise.resolve(unsignedGoogleIdToken({ nonce }))],
    ['no nonce', () => signGoogleIdToken({})],
    ['a malformed token', () => Promise.resolve('not-a-jwt')],
  ])('answers 401 INVALID_CREDENTIALS for %s, and the nonce stays usable', async (_name, make) => {
    const { userId, token } = await verifiedAccount();
    const nonce = await nonceOf(token);
    const from = logMark();

    expectError(await link(token, recordSecret(await make(nonce))), 'INVALID_CREDENTIALS', 401);

    expect((await tokenOfNonce(nonce))?.consumed).toBe(false);
    expect(await identitiesOf(userId)).toEqual([]);
    expect(await isRevoked(token)).toBe(false);
    expect(outcomes('auth.google.link', from)).toEqual([
      { level: WARN, outcome: 'INVALID_CREDENTIALS', userId },
    ]);
    // The same nonce still links with a valid token.
    expectUser(await link(token, await googleIdToken({ nonce })), 200);
  });

  it('answers 401 before 400: an invalid ID token with an unknown nonce is not a token error', async () => {
    const { token } = await verifiedAccount();
    const idToken = await signGoogleIdToken({ nonce: unknownToken() }, 'forged');
    expectError(await link(token, recordSecret(idToken)), 'INVALID_CREDENTIALS', 401);
  });

  it('answers 409 before 400: an expired nonce for an account that is already linked', async () => {
    const { userId, token } = await verifiedAccount();
    const expired = await nonceOf(token);
    const used = await nonceOf(token);
    const linked = await link(token, await googleIdToken({ nonce: used }));
    expectUser(linked, 200);
    await expireToken(expired);

    const response = await link(
      sessionTokenOf(linked),
      await googleIdToken({ sub: fakeSubject(), nonce: expired }),
    );

    expectError(response, 'GOOGLE_ALREADY_LINKED', 409);
    expect(await identitiesOf(userId)).toHaveLength(1);
  });

  it('locks the user row before it touches the token row', async () => {
    const { userId, token } = await verifiedAccount();
    const nonce = await nonceOf(token);
    const row = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM auth_tokens WHERE token_verifier = ${verifierOf(nonce)}`;
    const barrier = useBarrier();
    const locked = barrier.checkpoint('link locked the user row', 'afterLock', {
      label: 'auth.google.link',
      level: 'entity',
      table: 'users',
    });
    const idToken = await googleIdToken({ nonce });

    const pending = link(token, idToken).then((response) => response);
    expect(await locked.reached).toMatchObject({ mode: 'UPDATE', lockedIds: [userId] });
    // The token row is not locked yet: NOWAIT would fail at once if it were.
    const free = await testDb().prisma.$transaction(
      (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM auth_tokens WHERE id = ${row[0]?.id ?? ''}::uuid FOR UPDATE NOWAIT`,
    );
    expect(free).toHaveLength(1);
    locked.release();

    expectUser(await pending, 200);
  });

  it('answers 400 with field paths for a body that breaks the contract', async () => {
    const { token } = await verifiedAccount();
    expectFields(await link(token, undefined), ['body.idToken']);
    expectFields(await link(token, ''), ['body.idToken']);
    expectFields(await link(token, 12), ['body.idToken']);
    expectFields(
      await api()
        .post('/me/google-link')
        .set('Cookie', cookie(token))
        .send({ idToken: 'a', extra: true }),
      ['body.extra'],
    );
  });
});

describe('POST /me/google-link: the session that asked', () => {
  it.each([
    [
      'a password reset',
      async ({ userId, email }: { userId: string; email: string; token: string }) => {
        expectDone(await api().post('/auth/password-reset').send({ email }), 202);
        const reset = await latestToken(userId, 'PASSWORD_RESET');
        const body = { token: reset, newPassword: NEW_PASSWORD };
        expectDone(await api().post('/auth/password-reset/confirm').send(body), 204);
      },
    ],
    [
      'a sign-out',
      async ({ token }: { userId: string; email: string; token: string }) => {
        expect((await api().post('/auth/logout').set('Cookie', cookie(token))).status).toBe(204);
      },
    ],
  ])(
    'answers 401 and starts no session when %s revoked the session after the guard admitted the link',
    async (_name, revoke) => {
      const user = await verifiedAccount();
      const nonce = await nonceOf(user.token);
      const idToken = await googleIdToken({ nonce });
      const barrier = useBarrier();
      const beforeLock = barrier.checkpoint('link before its user-row lock', 'beforeLock', {
        label: 'auth.google.link',
        level: 'entity',
        table: 'users',
      });
      const pending = link(user.token, idToken).then((response) => response);
      await beforeLock.reached;
      await revoke(user);
      const from = logMark();
      beforeLock.release();

      expectError(await pending, 'UNAUTHENTICATED', 401);

      expect(await isRevoked(user.token)).toBe(true);
      expect(await liveSessions(user.userId)).toBe(0);
      expect(await identitiesOf(user.userId)).toEqual([]);
      expect((await tokenOfNonce(nonce))?.consumed).toBe(false);
      expect(outcomes('auth.google.link', from)).toEqual([
        { level: WARN, outcome: 'UNAUTHENTICATED', userId: user.userId },
      ]);
    },
  );
});

/** Sends a link, signs the session out after the guard admitted it, and returns its answer. */
async function linkAfterSignOut(
  token: string,
  idToken: string,
): Promise<Awaited<ReturnType<typeof link>>> {
  const barrier = useBarrier();
  const beforeLock = barrier.checkpoint('link before its user-row lock', 'beforeLock', {
    label: 'auth.google.link',
    level: 'entity',
    table: 'users',
  });
  const pending = link(token, idToken).then((response) => response);
  await beforeLock.reached;
  expect((await api().post('/auth/logout').set('Cookie', cookie(token))).status).toBe(204);
  beforeLock.release();
  return pending;
}

describe('POST /me/google-link: a revoked session is answered first', () => {
  it('answers 401, not 400, for an unknown nonce', async () => {
    const { token } = await verifiedAccount();
    const idToken = await googleIdToken({ nonce: unknownToken() });

    expectError(await linkAfterSignOut(token, idToken), 'UNAUTHENTICATED', 401);
  });

  it('answers 401, not 409, for an account that is already linked', async () => {
    const { userId, token } = await verifiedAccount();
    const first = await nonceOf(token);
    const second = await nonceOf(token);
    // Another session of the user, made before the account is linked; it keeps working after.
    const other = await extraSession(userId);
    expectUser(await link(token, await googleIdToken({ nonce: first })), 200);
    const idToken = await googleIdToken({ nonce: second });

    expectError(await linkAfterSignOut(other, idToken), 'UNAUTHENTICATED', 401);
    expect(await identitiesOf(userId)).toHaveLength(1);
  });
});

describe('POST /me/google-link: claims that must not decide', () => {
  it('links whatever email Google reports, and never changes the account that owns that address', async () => {
    const stranger = await verifiedAccount();
    const strangerBefore = await accountState(stranger.userId);
    const { before, userId: otherUser } = await bystander();
    const { userId, email, token } = await verifiedAccount();
    const nonce = await nonceOf(token);

    const response = await link(
      token,
      await googleIdToken({
        nonce,
        email: stranger.email,
        email_verified: true,
        hd: 'example.test',
      }),
    );

    expect(expectUser(response, 200)).toMatchObject({ id: userId, email, googleLinked: true });
    expect(await identitiesOf(userId)).toMatchObject([{ emailAtLink: stranger.email }]);
    expect(await accountState(stranger.userId)).toEqual(strangerBefore);
    expect(await identitiesOf(stranger.userId)).toEqual([]);
    expect(await accountState(otherUser)).toEqual(before);
  });

  it('links an account whose token carries an address that fails the email rules, with no email at link', async () => {
    const { userId, token } = await verifiedAccount();
    const nonce = await nonceOf(token);

    expectUser(await link(token, await googleIdToken({ nonce, email: 'not an address' })), 200);

    expect(await identitiesOf(userId)).toMatchObject([{ emailAtLink: null }]);
  });
});

describe('the link routes: an unreachable key endpoint', () => {
  it('answers 500 INTERNAL_ERROR and leaves the nonce, the identity and the session', async () => {
    const { userId, token } = await verifiedAccount();
    const nonce = await nonceOf(token);
    const idToken = await googleIdToken({ nonce });
    const from = logMark();
    useFailingGoogleKeySet(new errors.JWKSTimeout());

    expectError(await link(token, idToken), 'INTERNAL_ERROR', 500);

    expect((await tokenOfNonce(nonce))?.consumed).toBe(false);
    expect(await identitiesOf(userId)).toEqual([]);
    expect(await isRevoked(token)).toBe(false);
    expect(logged('auth.google.link', from)).toEqual([]);
  });
});

describe('concurrent links and sign-ups', () => {
  it('lets one of two users linking one Google account win; the other gets 409 GOOGLE_ACCOUNT_IN_USE', async () => {
    const sub = fakeSubject();
    const first = await verifiedAccount();
    const second = await verifiedAccount();
    const firstNonce = await nonceOf(first.token);
    const secondNonce = await nonceOf(second.token);
    const firstId = await googleIdToken({ sub, nonce: firstNonce });
    const secondId = await googleIdToken({ sub, nonce: secondNonce });
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first link before COMMIT', 'beforeCommit', {
      label: 'auth.google.link',
    });

    const winner = link(first.token, firstId).then((response) => response);
    await firstHolds.reached;
    const holderPid = await idleInTransactionPid();
    const loser = link(second.token, secondId).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL
    firstHolds.release();

    expectUser(await winner, 200);
    expectError(await loser, 'GOOGLE_ACCOUNT_IN_USE', 409);
    expect(await identitiesWithSubject(sub)).toBe(1);
    expect(await identitiesOf(first.userId)).toHaveLength(1);
    expect(await identitiesOf(second.userId)).toEqual([]);
    // The loser keeps its session and its nonce.
    expect(await isRevoked(second.token)).toBe(false);
    expect((await tokenOfNonce(secondNonce))?.consumed).toBe(false);
    expect((await tokenOfNonce(firstNonce))?.consumed).toBe(true);
  });

  it('signs a sign-up in to the user a racing link just bound to the Google account', async () => {
    const sub = fakeSubject();
    const { userId, token } = await verifiedAccount();
    const nonce = await nonceOf(token);
    const linkToken = await googleIdToken({ sub, nonce });
    const newcomer = gmailAddress();
    const signUpToken = await googleIdToken({ sub, email: newcomer });
    const barrier = useBarrier();
    const linkHolds = barrier.checkpoint('link before COMMIT', 'beforeCommit', {
      label: 'auth.google.link',
    });

    const linking = link(token, linkToken).then((response) => response);
    await linkHolds.reached;
    const holderPid = await idleInTransactionPid();
    const signingUp = api()
      .post('/auth/google')
      .send({ idToken: signUpToken })
      .then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL
    linkHolds.release();

    expectUser(await linking, 200);
    expect(expectUser(await signingUp, 200).id).toBe(userId);
    // The sign-up that lost the Google account created no user.
    const [created] = await testDb().prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM users WHERE email = ${newcomer}::citext`;
    expect(created?.count).toBe(0);
    expect(await identitiesWithSubject(sub)).toBe(1);
  });
});

describe('the link routes: access, limits and logs', () => {
  it('answers 403 EMAIL_NOT_VERIFIED to an unverified session and 401 to none', async () => {
    const { token } = await account();
    const nonce = unknownToken();
    const idToken = await googleIdToken({ nonce });

    expectError(await start(token), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await link(token, idToken), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await start(), 'UNAUTHENTICATED', 401);
    expectError(await link(undefined, idToken), 'UNAUTHENTICATED', 401);
  });

  it('answers 403 to a request from another origin and changes nothing', async () => {
    const { userId, token } = await verifiedAccount();
    const nonce = await nonceOf(token);
    const idToken = await googleIdToken({ nonce });

    expectError(await start(token).set('Origin', OTHER_ORIGIN), 'FORBIDDEN', 403);
    expectError(await link(token, idToken).set('Origin', OTHER_ORIGIN), 'FORBIDDEN', 403);

    expect(await linkTokensOf(userId)).toBe(1);
    expect(await identitiesOf(userId)).toEqual([]);
    expect(await isRevoked(token)).toBe(false);
  });

  it('limits start and link per account with one counter, refusals and invalid bodies included', async () => {
    const { userId, token } = await verifiedAccount();
    const other = await extraSession(userId);
    for (let i = 0; i < LINK_ACCOUNT_LIMIT.limit; i += 1) {
      if (i % 2 === 0) expect((await start(token)).status).toBe(200);
      else expectFields(await link(other, ''), ['body.idToken']);
    }
    const from = logMark();

    expectLimited(await start(token), LINK_ACCOUNT_LIMIT.windowSeconds);
    expectLimited(await link(other, 'a'), LINK_ACCOUNT_LIMIT.windowSeconds);

    expect(await linkTokensOf(userId)).toBe(LINK_ACCOUNT_LIMIT.limit / 2);
    expect(logged('rate_limit.refused', from)).toMatchObject([
      { limit: 'me.google-link.account' },
      { limit: 'me.google-link.account' },
    ]);
    expect(logged('auth.google.link-start', from)).toEqual([]);
    // Another account has its own counter.
    expect((await start((await verifiedAccount()).token)).status).toBe(200);
  });

  it('leaves the nonce, the identity and the session, and no OK line, when the transaction fails before COMMIT', async () => {
    const { userId, token } = await verifiedAccount();
    const nonce = await nonceOf(token);
    const idToken = await googleIdToken({ nonce });
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.google.link') throw new Error('Forced failure before COMMIT');
      },
    });
    const from = logMark();

    expectError(await link(token, idToken), 'INTERNAL_ERROR', 500);

    expect((await tokenOfNonce(nonce))?.consumed).toBe(false);
    expect(await identitiesOf(userId)).toEqual([]);
    expect(await isRevoked(token)).toBe(false);
    expect(logged('auth.google.link', from)).toEqual([]);
  });

  it('leaves no token and no OK line when the start fails before COMMIT', async () => {
    const { userId, token } = await verifiedAccount();
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.google.link-start')
          throw new Error('Forced failure before COMMIT');
      },
    });
    const from = logMark();

    expectError(await start(token), 'INTERNAL_ERROR', 500);

    expect(await linkTokensOf(userId)).toBe(0);
    expect(logged('auth.google.link-start', from)).toEqual([]);
  });

  it('writes no email address, ID token, nonce, Google subject or cookie to any log line', () => {
    expectNoSecretLogged();
  });
});
