// Google sign-in and sign-up through the real AppModule on real PostgreSQL, with ID tokens signed
// by a local key and verified against a local key set (no test reaches Google): sign-up creates
// the user and the identity, a second sign-in reuses them, a matching email merges nothing, the
// email-proof rule (a Google-authoritative address), the presented session revoked, the lock, two concurrent sign-ups of
// one new Google account, the limit, and no email address, ID token or Google subject in
// any log line.
import { errors } from 'jose';
import {
  account,
  accountState,
  api,
  bystander,
  cookie,
  emailJobsOf,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectUser,
  fakeEmail,
  gmailAddress,
  googleIdToken,
  idleInTransactionPid,
  INFO,
  isRevoked,
  liveSessions,
  lockWaiterPid,
  logged,
  logMark,
  OTHER_ORIGIN,
  outcomes,
  PUBLIC_ORIGIN,
  recordSecret,
  sessionTokenOf,
  setupAccountsApp,
  signIn,
  testDb,
  tokensOf,
  useBarrier,
  useFailingGoogleKeySet,
  useTransactionHooks,
  verifiedAccount,
  WARN,
} from '../support/accounts-app';
import { waitUntilBlocked } from '../support/barrier';
import {
  fakeSubject,
  OTHER_CLIENT_ID,
  signGoogleIdToken,
  unsignedGoogleIdToken,
} from '../support/google-id-tokens';

setupAccountsApp({ google: true });

// The limit of this slice, written out here and not imported from the source.
const GOOGLE_IP_LIMIT = { limit: 30, windowSeconds: 600 };

function signInWith(
  idToken: unknown,
  sessionToken?: string,
): ReturnType<ReturnType<typeof api>['post']> {
  const request = api().post('/auth/google').send({ idToken });
  return sessionToken === undefined ? request : request.set('Cookie', cookie(sessionToken));
}

interface UserRow {
  readonly id: string;
  readonly name: string;
  readonly verified: boolean;
}

async function usersWithEmail(email: string): Promise<UserRow[]> {
  return testDb().prisma.$queryRaw<UserRow[]>`
    SELECT id, name, email_verified_at IS NOT NULL AS verified
      FROM users WHERE email = ${email}::citext`;
}

interface IdentityRow {
  readonly userId: string;
  readonly emailAtLink: string | null;
}

async function identitiesOf(sub: string): Promise<IdentityRow[]> {
  return testDb().prisma.$queryRaw<IdentityRow[]>`
    SELECT user_id AS "userId", email_at_link::text AS "emailAtLink"
      FROM google_identities WHERE provider_subject = ${sub}`;
}

async function counts(): Promise<{ users: number; identities: number }> {
  const [row] = await testDb().prisma.$queryRaw<{ users: number; identities: number }[]>`
    SELECT (SELECT count(*) FROM users)::int AS users,
           (SELECT count(*) FROM google_identities)::int AS identities`;
  return row ?? { users: -1, identities: -1 };
}

async function hasPassword(userId: string): Promise<boolean> {
  const [row] = await testDb().prisma.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM password_credentials WHERE user_id = ${userId}::uuid) AS found`;
  return row?.found === true;
}

describe('POST /auth/google: sign-up', () => {
  it('creates the user and the identity without a password, and starts a session', async () => {
    const { before, userId: otherUser } = await bystander();
    const sub = fakeSubject();
    const email = gmailAddress();
    const from = logMark();

    const response = await signInWith(await googleIdToken({ sub, email, name: '  Fake Person  ' }));

    const user = expectUser(response, 201);
    expect(user).toMatchObject({
      name: 'Fake Person',
      email,
      emailVerified: true,
      hasPassword: false,
      googleLinked: true,
    });
    expect(await usersWithEmail(email)).toEqual([
      { id: user.id, name: 'Fake Person', verified: true },
    ]);
    expect(await identitiesOf(sub)).toEqual([{ userId: user.id, emailAtLink: email }]);
    expect(await hasPassword(user.id)).toBe(false);
    expect(await liveSessions(user.id)).toBe(1);
    const me = await api()
      .get('/me')
      .set('Cookie', cookie(sessionTokenOf(response)));
    expect(me.status).toBe(200);
    expect(outcomes('auth.google', from)).toEqual([
      { level: INFO, outcome: 'SIGNED_UP', userId: user.id },
    ]);
    expect(await accountState(otherUser)).toEqual(before);
  });

  it('signs in to the same user the second time, with a new session and no new row', async () => {
    const sub = fakeSubject();
    const email = gmailAddress();
    const first = await signInWith(await googleIdToken({ sub, email }));
    const user = expectUser(first, 201);
    const before = await counts();
    const from = logMark();

    const second = await signInWith(await googleIdToken({ sub, email }));

    expect(expectUser(second, 200)).toEqual(user);
    expect(sessionTokenOf(second)).not.toBe(sessionTokenOf(first));
    expect(await counts()).toEqual(before);
    expect(await liveSessions(user.id)).toBe(2);
    expect(outcomes('auth.google', from)).toEqual([
      { level: INFO, outcome: 'SIGNED_IN', userId: user.id },
    ]);
  });

  it('signs in a linked account whose token carries no email', async () => {
    const sub = fakeSubject();
    const user = expectUser(
      await signInWith(await googleIdToken({ sub, email: gmailAddress() })),
      201,
    );
    const again = await signInWith(await googleIdToken({ sub, omit: ['email', 'email_verified'] }));
    expect(expectUser(again, 200).id).toBe(user.id);
  });

  it('answers 409 for the email of a password account and merges nothing', async () => {
    const { userId, email } = await account();
    const { before, userId: otherUser } = await bystander();
    const sub = fakeSubject();
    const rows = await counts();
    const from = logMark();

    // Whatever the case of the address in the token.
    const response = await signInWith(
      await googleIdToken({
        sub,
        email: email.toUpperCase(),
        email_verified: true,
        hd: 'example.test',
      }),
    );

    expectError(response, 'EMAIL_ALREADY_REGISTERED', 409);
    expect(await counts()).toEqual(rows);
    expect(await identitiesOf(sub)).toEqual([]);
    expect(await usersWithEmail(email)).toHaveLength(1);
    expect(await liveSessions(userId)).toBe(1);
    expect(outcomes('auth.google', from)).toEqual([
      { level: WARN, outcome: 'EMAIL_ALREADY_REGISTERED', userId: null },
    ]);
    expect(await accountState(otherUser)).toEqual(before);
  });

  it('answers 409 for the email of an account that has a Google account of its own', async () => {
    const email = gmailAddress();
    expectUser(await signInWith(await googleIdToken({ email })), 201);
    const sub = fakeSubject();

    expectError(
      await signInWith(await googleIdToken({ sub, email })),
      'EMAIL_ALREADY_REGISTERED',
      409,
    );

    expect(await identitiesOf(sub)).toEqual([]);
  });

  it('stores the address as the normalized email, and as the email at link', async () => {
    const sub = fakeSubject();
    const local = `Mixed.Case-${fakeSubject()}`;
    const email = recordSecret(`${local}@GMAIL.com`);

    const user = expectUser(await signInWith(await googleIdToken({ sub, email })), 201);

    expect(user.email).toBe(`${local.toLowerCase()}@gmail.com`);
    expect(await identitiesOf(sub)).toEqual([
      { userId: user.id, emailAtLink: `${local.toLowerCase()}@gmail.com` },
    ]);
  });

  it.each([
    ['is absent', undefined],
    ['is not an address', 'not an address'],
    ['is longer than 254 characters', `${'a'.repeat(250)}@gmail.com`],
    ['has an international domain', 'user@bücher.example'],
  ])('answers 401 and creates nothing when the email %s', async (_name, claim) => {
    const sub = fakeSubject();
    const rows = await counts();
    const from = logMark();
    const claims = claim === undefined ? { sub, omit: ['email'] } : { sub, email: claim };

    expectError(await signInWith(await googleIdToken(claims)), 'INVALID_CREDENTIALS', 401);

    expect(await counts()).toEqual(rows);
    expect(outcomes('auth.google', from)).toEqual([
      { level: WARN, outcome: 'EMAIL_UNUSABLE', userId: null },
    ]);
  });

  it.each([
    ['a verified Gmail address', true, 'gmail', { email_verified: true }],
    [
      'a verified address of a hosted domain',
      true,
      'other',
      { email_verified: true, hd: 'example.test' },
    ],
    ['a verified third-party address', false, 'other', { email_verified: true }],
    ['an unverified Gmail address', false, 'gmail', { email_verified: false }],
    ['an unverified hosted address', false, 'other', { email_verified: false, hd: 'example.test' }],
    ['the string "true" for Gmail', false, 'gmail', { email_verified: 'true' }],
    ['an empty hosted domain', false, 'other', { email_verified: true, hd: '' }],
  ] as const)(
    '%s gives an account whose email verified is %s',
    async (_name, verified, kind, claims) => {
      const email = kind === 'gmail' ? gmailAddress() : fakeEmail();

      const response = await signInWith(await googleIdToken({ email, ...claims }));

      const user = expectUser(response, 201);
      expect(user.emailVerified).toBe(verified);
      const tokens = await tokensOf(user.id, 'EMAIL_VERIFICATION');
      const jobs = await emailJobsOf(user.id, 'EMAIL_VERIFICATION');
      expect(tokens).toHaveLength(verified ? 0 : 1);
      expect(jobs).toHaveLength(verified ? 0 : 1);
      if (!verified) {
        expect(jobs[0]).toMatchObject({
          payload: { authTokenId: tokens[0]?.id },
          lifetimeSeconds: 86_400,
        });
        // An unverified account cannot use a verified-only route until it confirms.
        const route = await api()
          .post('/me/google-link/start')
          .set('Cookie', cookie(sessionTokenOf(response)));
        expectError(route, 'EMAIL_NOT_VERIFIED', 403);
      }
    },
  );

  it.each([
    ['trims the name claim', { name: '  Fake Person  ' }, 'Fake Person'],
    ['falls back to the local part without a name', { omit: ['name'] }, null],
    ['falls back for a blank name', { name: '   ' }, null],
    ['falls back for a name over 100 characters', { name: 'n'.repeat(101) }, null],
  ] as const)('%s', async (_name, claims, expected) => {
    const email = gmailAddress();

    const user = expectUser(await signInWith(await googleIdToken({ email, ...claims })), 201);

    expect(user.name).toBe(expected ?? email.split('@')[0]);
  });
});

describe('POST /auth/google: claims that must not decide', () => {
  it('cuts the local part to the name limit when the token has no usable name', async () => {
    const local = recordSecret(`${'a'.repeat(120)}-${fakeSubject()}`);
    const email = recordSecret(`${local}@gmail.com`);

    const user = expectUser(await signInWith(await googleIdToken({ email, omit: ['name'] })), 201);

    expect(user.name).toBe(local.slice(0, 100));
    expect(user.email).toBe(email);
  });

  it('signs a linked account in whatever email the token carries, and never changes an account', async () => {
    const sub = fakeSubject();
    const own = gmailAddress();
    const user = expectUser(await signInWith(await googleIdToken({ sub, email: own })), 201);
    const stranger = await verifiedAccount();
    const { before, userId: otherUser } = await bystander();
    const rows = await counts();

    for (const claims of [
      { email: stranger.email, email_verified: true, hd: 'example.test' },
      { email: 'not an address' },
      { email: gmailAddress(), email_verified: true },
    ]) {
      const response = await signInWith(await googleIdToken({ sub, ...claims }));
      expect(expectUser(response, 200)).toMatchObject({ id: user.id, email: own });
    }

    expect(await counts()).toEqual(rows);
    expect(await usersWithEmail(stranger.email)).toHaveLength(1);
    expect(await identitiesOf(sub)).toEqual([{ userId: user.id, emailAtLink: own }]);
    expect(await accountState(stranger.userId)).toMatchObject({ liveSessions: 1 });
    expect(await accountState(otherUser)).toEqual(before);
  });
});

describe('POST /auth/google: an unreachable key endpoint', () => {
  it.each([
    ['a timeout', () => new errors.JWKSTimeout()],
    ['an invalid key set', () => new errors.JWKSInvalid('no keys')],
    ['a network error', () => new TypeError('fetch failed')],
  ])('answers 500 INTERNAL_ERROR for %s, and creates nothing', async (_name, makeError) => {
    const idToken = await googleIdToken({ email: gmailAddress() });
    const rows = await counts();
    const from = logMark();
    useFailingGoogleKeySet(makeError());

    expectError(await signInWith(idToken), 'INTERNAL_ERROR', 500);

    expect(await counts()).toEqual(rows);
    expect(logged('auth.google', from)).toEqual([]);
    expect(logged('http.exception', from)).toMatchObject([{ status: 500 }]);
  });
});

describe('POST /auth/google: invalid ID tokens', () => {
  it.each([
    ['a forged signature', () => signGoogleIdToken({}, 'forged')],
    ['an unknown key', () => signGoogleIdToken({}, 'unknown')],
    ['another audience', () => signGoogleIdToken({ aud: OTHER_CLIENT_ID })],
    ['another issuer', () => signGoogleIdToken({ iss: 'https://evil.example.test' })],
    ['an expired token', () => signGoogleIdToken({ expiresIn: -1 })],
    ['alg none', () => Promise.resolve(unsignedGoogleIdToken())],
    ['a malformed token', () => Promise.resolve('not-a-jwt')],
  ])('answers 401 and changes nothing for %s', async (_name, make) => {
    const rows = await counts();
    const from = logMark();
    const idToken = recordSecret(await make());

    expectError(await signInWith(idToken), 'INVALID_CREDENTIALS', 401);

    expect(await counts()).toEqual(rows);
    expect(outcomes('auth.google', from)).toEqual([
      { level: WARN, outcome: 'INVALID_CREDENTIALS', userId: null },
    ]);
  });

  it('leaves the presented session alone when the token is invalid', async () => {
    const { token, userId } = await verifiedAccount();
    expectError(
      await signInWith(await signGoogleIdToken({}, 'forged'), token),
      'INVALID_CREDENTIALS',
      401,
    );
    expect(await isRevoked(token)).toBe(false);
    expect(await liveSessions(userId)).toBe(1);
  });

  it('answers 400 with field paths for a body that breaks the contract', async () => {
    expectFields(await api().post('/auth/google').send({}), ['body.idToken']);
    expectFields(await signInWith(''), ['body.idToken']);
    expectFields(await signInWith('x'.repeat(4097)), ['body.idToken']);
    expectFields(await signInWith(12), ['body.idToken']);
    expectFields(await api().post('/auth/google').send({ idToken: 'a', extra: true }), [
      'body.extra',
    ]);
  });
});

describe('POST /auth/google: sessions and locks', () => {
  it('revokes the session the request presents, whoever owns it, and starts a new one', async () => {
    const owner = await verifiedAccount();
    const sub = fakeSubject();

    const response = await signInWith(
      await googleIdToken({ sub, email: gmailAddress() }),
      owner.token,
    );

    const user = expectUser(response, 201);
    expect(user.id).not.toBe(owner.userId);
    expect(await isRevoked(owner.token)).toBe(true);
    expect(await liveSessions(owner.userId)).toBe(0);
    expect(await liveSessions(user.id)).toBe(1);
  });

  it('ignores a cookie that names no valid session', async () => {
    const owner = await verifiedAccount();

    const response = await signInWith(
      await googleIdToken({ email: gmailAddress() }),
      'not-a-session',
    );

    expectUser(response, 201);
    expect(await liveSessions(owner.userId)).toBe(1);
  });

  it('locks the user row FOR SHARE until COMMIT when it signs in to a linked account', async () => {
    const sub = fakeSubject();
    const user = expectUser(
      await signInWith(await googleIdToken({ sub, email: gmailAddress() })),
      201,
    );
    const barrier = useBarrier();
    const locked = barrier.checkpoint('sign-in locked the user row', 'afterLock', {
      label: 'auth.google',
      level: 'entity',
      table: 'users',
    });

    const pending = signInWith(await googleIdToken({ sub })).then((response) => response);
    expect(await locked.reached).toMatchObject({ mode: 'SHARE', lockedIds: [user.id] });
    // A credential change takes FOR UPDATE on this row: it would have to wait.
    await expect(
      testDb().prisma.$transaction(
        (tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE NOWAIT`,
      ),
    ).rejects.toThrow();
    locked.release();

    expect(expectUser(await pending, 200).id).toBe(user.id);
  });

  it('signs in an account whose password reset is required: only password sign-in refuses it', async () => {
    const { userId, email } = await verifiedAccount();
    const sub = fakeSubject();
    await testDb().prisma.$executeRaw`
      INSERT INTO google_identities (id, user_id, provider_subject)
      VALUES (gen_random_uuid(), ${userId}::uuid, ${sub})`;
    await testDb().prisma.$executeRaw`
      UPDATE password_credentials SET requires_reset = true WHERE user_id = ${userId}::uuid`;

    expect(expectUser(await signInWith(await googleIdToken({ sub })), 200).id).toBe(userId);
    expectError(await signIn(email), 'PASSWORD_RESET_REQUIRED', 403);
  });
});

describe('POST /auth/google: concurrent sign-ups of one new Google account', () => {
  it('signs the second request in to the user the first one created', async () => {
    const sub = fakeSubject();
    const email = gmailAddress();
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first sign-up before COMMIT', 'beforeCommit', {
      label: 'auth.google',
    });
    const from = logMark();

    const first = signInWith(await googleIdToken({ sub, email })).then((response) => response);
    await firstHolds.reached;
    const holderPid = await idleInTransactionPid();
    const second = signInWith(await googleIdToken({ sub, email })).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL
    firstHolds.release();

    const created = expectUser(await first, 201);
    const signedIn = expectUser(await second, 200);
    expect(signedIn).toEqual(created);
    expect(await usersWithEmail(email)).toHaveLength(1);
    expect(await identitiesOf(sub)).toEqual([{ userId: created.id, emailAtLink: email }]);
    expect(await liveSessions(created.id)).toBe(2);
    expect(outcomes('auth.google', from)).toEqual([
      { level: INFO, outcome: 'SIGNED_UP', userId: created.id },
      { level: INFO, outcome: 'SIGNED_IN', userId: created.id },
    ]);
  });

  it('gives the second request a 409 when the first one belongs to another Google account', async () => {
    const email = gmailAddress();
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first sign-up before COMMIT', 'beforeCommit', {
      label: 'auth.google',
    });
    const otherSub = fakeSubject();

    const first = signInWith(await googleIdToken({ email })).then((response) => response);
    await firstHolds.reached;
    const second = signInWith(await googleIdToken({ sub: otherSub, email })).then(
      (response) => response,
    );
    await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    firstHolds.release();

    expectUser(await first, 201);
    expectError(await second, 'EMAIL_ALREADY_REGISTERED', 409);
    expect(await usersWithEmail(email)).toHaveLength(1);
    expect(await identitiesOf(otherSub)).toEqual([]);
  });
});

describe('POST /auth/google: protection, limit and logs', () => {
  it('answers 403 to a request from another origin and creates nothing', async () => {
    const rows = await counts();
    const idToken = await googleIdToken({ email: gmailAddress() });

    expectError(await signInWith(idToken).set('Origin', OTHER_ORIGIN), 'FORBIDDEN', 403);
    expect((await signInWith(idToken).set('Origin', PUBLIC_ORIGIN)).status).toBe(201);

    expect((await counts()).users).toBe(rows.users + 1);
  });

  it('limits sign-in attempts per address, invalid tokens included', async () => {
    for (let i = 0; i < GOOGLE_IP_LIMIT.limit; i += 1) {
      expectError(await signInWith('not-a-jwt'), 'INVALID_CREDENTIALS', 401);
    }
    const from = logMark();

    expectLimited(
      await signInWith(await googleIdToken({ email: gmailAddress() })),
      GOOGLE_IP_LIMIT.windowSeconds,
    );

    expect(logged('rate_limit.refused', from)).toMatchObject([{ limit: 'auth.google.ip' }]);
    expect(logged('auth.google', from)).toEqual([]);
  });

  it('leaves no user, no identity and no OK line when the transaction fails before COMMIT', async () => {
    const sub = fakeSubject();
    const email = gmailAddress();
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.google') throw new Error('Forced failure before COMMIT');
      },
    });
    const from = logMark();

    expectError(await signInWith(await googleIdToken({ sub, email })), 'INTERNAL_ERROR', 500);

    expect(await usersWithEmail(email)).toEqual([]);
    expect(await identitiesOf(sub)).toEqual([]);
    expect(logged('auth.google', from)).toEqual([]);
  });

  it('writes no email address, ID token, Google subject or cookie to any log line', () => {
    expectNoSecretLogged();
  });
});
