// Password reset through the real AppModule on real PostgreSQL: one 202 for every address with
// a token and an email job only for a password account, the confirmation that stores the new
// hash, clears requiresReset, consumes the user's other reset tokens and revokes every session
// under the user-row lock (V-09), one answer for every unusable token, sign-in against a reset
// in both directions shown waiting in PostgreSQL, the rate limits, and no secret in any log line.
import { errorEnvelopeSchema } from '@workaholyx/contracts';
import * as passwords from '../../src/modules/identity/passwords';
import {
  account,
  accountState,
  api,
  bystander,
  cookie,
  credentialOf,
  emailJobsOf,
  expectDone,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectUser,
  expireToken,
  fakeEmail,
  googleOnlyUser,
  INFO,
  isRevoked,
  latestToken,
  liveSessions,
  logged,
  logMark,
  lockWaiterPid,
  NEW_PASSWORD,
  newSession,
  idleInTransactionPid,
  OTHER_ORIGIN,
  openTransactions,
  outcomes,
  PUBLIC_ORIGIN,
  sessionTokenOf,
  setupAccountsApp,
  signIn,
  testDb,
  tokensOf,
  unknownToken,
  useBarrier,
  useTransactionHooks,
  verifierOf,
  WARN,
} from '../support/accounts-app';
import { waitUntilBlocked } from '../support/barrier';

setupAccountsApp();

// The limits of this slice, written out here and not imported from the source.
const REQUEST_IP_LIMIT = { limit: 10, windowSeconds: 3600 };
const REQUEST_EMAIL_LIMIT = { limit: 5, windowSeconds: 3600 };
const CONFIRM_IP_LIMIT = { limit: 10, windowSeconds: 600 };

function requestReset(email: unknown): ReturnType<ReturnType<typeof api>['post']> {
  return api().post('/auth/password-reset').send({ email });
}

function confirmReset(
  token: unknown,
  newPassword: unknown = NEW_PASSWORD,
): ReturnType<ReturnType<typeof api>['post']> {
  return api().post('/auth/password-reset/confirm').send({ token, newPassword });
}

/** Asks for a reset through the API and returns the token derived from the new row. */
async function resetToken(email: string, userId: string): Promise<string> {
  expectDone(await requestReset(email), 202);
  return latestToken(userId, 'PASSWORD_RESET');
}

async function consumedOf(userId: string): Promise<Record<string, boolean>> {
  const rows = await testDb().prisma.$queryRaw<{ id: string; consumed: boolean }[]>`
    SELECT id, consumed_at IS NOT NULL AS consumed FROM auth_tokens WHERE user_id = ${userId}::uuid`;
  return Object.fromEntries(rows.map((row) => [row.id, row.consumed]));
}

async function verifiedAt(userId: string): Promise<Date | null> {
  const [row] = await testDb().prisma.$queryRaw<{ at: Date | null }[]>`
    SELECT email_verified_at AS at FROM users WHERE id = ${userId}::uuid`;
  return row?.at ?? null;
}

describe('POST /auth/password-reset', () => {
  it('answers the same 202 to a password account, a Google-only account and an unknown address', async () => {
    const withPassword = await account(); // its email is not verified: it still gets the email
    const googleOnly = await googleOnlyUser();
    const before = await testDb().prisma.$queryRaw<{ tokens: number; jobs: number }[]>`
      SELECT (SELECT count(*)::int FROM auth_tokens) AS tokens, (SELECT count(*)::int FROM jobs) AS jobs`;

    const answers = [
      await api()
        .post('/auth/password-reset')
        .set('Origin', PUBLIC_ORIGIN)
        .send({ email: withPassword.email }),
      await requestReset(googleOnly.email),
      await requestReset(fakeEmail()),
    ];

    for (const response of answers) expectDone(response, 202);
    expect(new Set(answers.map((response) => JSON.stringify(response.body))).size).toBe(1);
    const rows = await tokensOf(withPassword.userId, 'PASSWORD_RESET');
    expect(rows).toHaveLength(1);
    expect(await emailJobsOf(withPassword.userId, 'PASSWORD_RESET')).toEqual([
      {
        payload: { authTokenId: rows[0]?.id },
        idempotencyKey: `send-email:${rows[0]?.id ?? ''}`,
        maxAttempts: 8,
        lifetimeSeconds: 3_600,
      },
    ]);
    expect(await tokensOf(googleOnly.userId, 'PASSWORD_RESET')).toEqual([]);
    const after = await testDb().prisma.$queryRaw<{ tokens: number; jobs: number }[]>`
      SELECT (SELECT count(*)::int FROM auth_tokens) AS tokens, (SELECT count(*)::int FROM jobs) AS jobs`;
    expect(after[0]).toEqual({
      tokens: (before[0]?.tokens ?? 0) + 1,
      jobs: (before[0]?.jobs ?? 0) + 1,
    });
  });

  it('issues a token to an account whose address is longer than 64 characters', async () => {
    const email = fakeEmail(40);
    expect(email.length).toBeGreaterThan(64);
    const { userId } = await account(email);

    expectDone(await requestReset(email), 202);

    expect(await tokensOf(userId, 'PASSWORD_RESET')).toHaveLength(1);
    expect(await emailJobsOf(userId, 'PASSWORD_RESET')).toHaveLength(1);
  });

  it('leaves no token, no job and no line when the transaction fails before COMMIT', async () => {
    const { userId, email } = await account();
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.password-reset.request') throw new Error('Forced failure');
      },
    });
    const from = logMark();

    expectError(await requestReset(email), 'INTERNAL_ERROR', 500);

    expect(await tokensOf(userId, 'PASSWORD_RESET')).toEqual([]);
    expect(await emailJobsOf(userId, 'PASSWORD_RESET')).toEqual([]);
    expect(logged('auth.password-reset.request', from)).toEqual([]);
  });

  it('runs one transaction for each of the three cases', async () => {
    const labels: string[] = [];
    useTransactionHooks({
      beforeCommit: (event) => {
        labels.push(event.label);
      },
    });
    const withPassword = await account();
    const googleOnly = await googleOnlyUser();
    labels.length = 0;

    await requestReset(withPassword.email);
    await requestReset(googleOnly.email);
    await requestReset(fakeEmail());

    expect(labels).toEqual(Array(3).fill('auth.password-reset.request'));
  });

  it('issues a token to an account whose password requires a reset', async () => {
    const { userId, email } = await account();
    await testDb().prisma.$executeRaw`
      UPDATE password_credentials SET requires_reset = true WHERE user_id = ${userId}::uuid`;
    expectDone(await requestReset(email), 202);
    expect(await tokensOf(userId, 'PASSWORD_RESET')).toHaveLength(1);
  });

  it('answers 400 with the path of every failed field, and 403 to another origin', async () => {
    expectFields(await requestReset('not-an-address'), ['body.email']);
    expectFields(await api().post('/auth/password-reset').send({}), ['body.email']);
    expectFields(await api().post('/auth/password-reset').send({ email: fakeEmail(), extra: 1 }), [
      'body.extra',
    ]);
    const { userId, email } = await account();
    const response = await api()
      .post('/auth/password-reset')
      .set('Origin', OTHER_ORIGIN)
      .send({ email });
    expectError(response, 'FORBIDDEN', 403);
    expect(await tokensOf(userId, 'PASSWORD_RESET')).toEqual([]);
  });

  it('limits requests per IP address, counted before the body is validated', async () => {
    for (let i = 0; i < REQUEST_IP_LIMIT.limit; i += 1) {
      expectFields(await requestReset('not-an-address'), ['body.email']);
    }
    const from = logMark();
    expectLimited(await requestReset(fakeEmail()), REQUEST_IP_LIMIT.windowSeconds);
    expect(logged('rate_limit.refused', from)).toMatchObject([{ limit: 'auth.password-reset.ip' }]);
  });

  it('limits requests per email address, whatever its case, and leaves other addresses alone', async () => {
    const { userId, email } = await account();
    for (let i = 0; i < REQUEST_EMAIL_LIMIT.limit; i += 1) {
      expectDone(await requestReset(i % 2 === 0 ? email : email.toUpperCase()), 202);
    }
    const from = logMark();

    expectLimited(
      await requestReset(` ${email.toUpperCase()} `),
      REQUEST_EMAIL_LIMIT.windowSeconds,
    );

    expect(await tokensOf(userId, 'PASSWORD_RESET')).toHaveLength(REQUEST_EMAIL_LIMIT.limit);
    expect(logged('rate_limit.refused', from)).toMatchObject([
      { limit: 'auth.password-reset.email' },
    ]);
    expect(logged('auth.password-reset.request', from)).toEqual([]);
    expectDone(await requestReset(fakeEmail()), 202);
  });

  it('counts an unknown address the same, so a 429 tells nothing about an account', async () => {
    const unknown = fakeEmail();
    for (let i = 0; i < REQUEST_EMAIL_LIMIT.limit; i += 1) {
      expectDone(await requestReset(unknown), 202);
    }
    const from = logMark();
    expectLimited(await requestReset(unknown), REQUEST_EMAIL_LIMIT.windowSeconds);
    expect(logged('rate_limit.refused', from)).toMatchObject([
      { limit: 'auth.password-reset.email' },
    ]);
  });
});

describe('POST /auth/password-reset/confirm', () => {
  it('confirms: 204, the new password signs in, the old one does not, and every session is revoked', async () => {
    const { userId, email, token } = await account();
    const second = await newSession(email);
    const reset = await resetToken(email, userId);
    const other = await bystander();

    const response = await api()
      .post('/auth/password-reset/confirm')
      .set('Origin', PUBLIC_ORIGIN)
      .set('Cookie', cookie(second))
      .send({ token: reset, newPassword: NEW_PASSWORD });

    expectDone(response, 204); // no Set-Cookie: a reset does not sign the user in
    expect(await isRevoked(token)).toBe(true);
    expect(await isRevoked(second)).toBe(true);
    expect(await liveSessions(userId)).toBe(0);
    for (const old of [token, second]) {
      expectError(await api().get('/me').set('Cookie', cookie(old)), 'UNAUTHENTICATED', 401);
    }
    expect(await verifiedAt(userId)).toBeNull(); // the email stays as it was
    expectError(await signIn(email), 'INVALID_CREDENTIALS', 401);
    expectUser(await signIn(email, NEW_PASSWORD), 200);
    expect((await credentialOf(userId))?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await accountState(other.userId)).toEqual(other.before); // only the token's owner
  });

  it('clears requiresReset: a sign-in that got 403 gets 200 with the new password', async () => {
    const { userId, email } = await account();
    await testDb().prisma.$executeRaw`
      UPDATE password_credentials SET requires_reset = true WHERE user_id = ${userId}::uuid`;
    expectError(await signIn(email), 'PASSWORD_RESET_REQUIRED', 403);

    expectDone(await confirmReset(await resetToken(email, userId)), 204);

    expect((await credentialOf(userId))?.requiresReset).toBe(false);
    const signedIn = await signIn(email, NEW_PASSWORD);
    expectUser(signedIn, 200);
    sessionTokenOf(signedIn);
  });

  it("consumes the user's other usable reset tokens, and no other token", async () => {
    const { userId, email } = await account();
    const other = await account();
    for (let i = 0; i < 3; i += 1) expectDone(await requestReset(email), 202);
    expectDone(await requestReset(other.email), 202);
    const [first, used, third] = await tokensOf(userId, 'PASSWORD_RESET');
    const [verification] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    await expireToken(first?.token ?? '');

    expectDone(await confirmReset(used?.token), 204);

    expect(await consumedOf(userId)).toEqual({
      [first?.id ?? '']: false, // expired, never used
      [used?.id ?? '']: true,
      [third?.id ?? '']: true,
      [verification?.id ?? '']: false,
    });
    expect(Object.values(await consumedOf(other.userId))).toEqual([false, false]);
    expectError(await confirmReset(third?.token, 'fake-third-password-0005'), 'TOKEN_INVALID', 400);
  });

  it('gives one 400 TOKEN_INVALID for a second use, an expired, a verification and an unknown token, without hashing', async () => {
    const { userId, email } = await account();
    const used = await resetToken(email, userId);
    expectDone(await confirmReset(used), 204);
    const expired = await resetToken(email, userId);
    await expireToken(expired);
    const verification = await latestToken(userId, 'EMAIL_VERIFICATION');
    const stored = await credentialOf(userId);
    const hash = jest.spyOn(passwords, 'hashPassword');
    const from = logMark();

    const answers = [
      await confirmReset(used, 'fake-again-password-0006'),
      await confirmReset(expired),
      await confirmReset(verification),
      await confirmReset(unknownToken()),
    ];

    for (const response of answers) expectError(response, 'TOKEN_INVALID', 400);
    expect(new Set(answers.map((response) => JSON.stringify(response.body))).size).toBe(1);
    expect(errorEnvelopeSchema.parse(answers[0]?.body).errors).toHaveLength(1);
    expect(hash).not.toHaveBeenCalled();
    expect(await credentialOf(userId)).toEqual(stored);
    expect(
      (await consumedOf(userId))[(await tokensOf(userId, 'EMAIL_VERIFICATION'))[0]?.id ?? ''],
    ).toBe(false);
    expect(outcomes('auth.password-reset.confirm', from)).toEqual(
      Array(4).fill({ level: WARN, outcome: 'TOKEN_INVALID', userId: null }),
    );
  });

  it('answers 400 with the path of every failed field', async () => {
    expectFields(await confirmReset('A'.repeat(42), 'short'), ['body.newPassword', 'body.token']);
    expectFields(await api().post('/auth/password-reset/confirm').send({}), [
      'body.newPassword',
      'body.token',
    ]);
    expectFields(
      await api()
        .post('/auth/password-reset/confirm')
        .send({ token: unknownToken(), newPassword: NEW_PASSWORD, extra: true }),
      ['body.extra'],
    );
  });

  it('answers 403 to a request from another origin and changes nothing', async () => {
    const { userId, email } = await account();
    const reset = await resetToken(email, userId);
    const stored = await credentialOf(userId);
    const response = await api()
      .post('/auth/password-reset/confirm')
      .set('Origin', OTHER_ORIGIN)
      .send({ token: reset, newPassword: NEW_PASSWORD });
    expectError(response, 'FORBIDDEN', 403);
    expect(await credentialOf(userId)).toEqual(stored);
  });

  it('changes nothing when the transaction fails before COMMIT', async () => {
    const { userId, email } = await account();
    const reset = await resetToken(email, userId);
    const stored = await credentialOf(userId);
    const tokensBefore = await consumedOf(userId);
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.password-reset.confirm') throw new Error('Forced failure');
      },
    });
    const from = logMark();

    expectError(await confirmReset(reset), 'INTERNAL_ERROR', 500);

    expect(await credentialOf(userId)).toEqual(stored);
    expect(await consumedOf(userId)).toEqual(tokensBefore);
    expect(await liveSessions(userId)).toBe(1);
    expect(logged('auth.password-reset.confirm', from)).toEqual([]);
  });

  it('locks the user row FOR UPDATE before it touches the token row', async () => {
    const { userId, email } = await account();
    const reset = await resetToken(email, userId);
    const barrier = useBarrier();
    const locked = barrier.checkpoint('reset locked the user row', 'afterLock', {
      label: 'auth.password-reset.confirm',
      level: 'entity',
      table: 'users',
    });

    const pending = confirmReset(reset).then((response) => response);
    expect(await locked.reached).toMatchObject({ mode: 'UPDATE', ids: [userId] });
    // The token row is not locked yet: NOWAIT would fail at once if it were.
    const free = await testDb().prisma.$transaction(
      (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM auth_tokens WHERE token_verifier = ${verifierOf(reset)} FOR UPDATE NOWAIT`,
    );
    expect(free).toHaveLength(1);
    locked.release();
    expectDone(await pending, 204);
  });

  it('hashes the new password with no transaction open', async () => {
    const { userId, email } = await account();
    const reset = await resetToken(email, userId);
    const open: string[][] = [];
    const realHash = passwords.hashPassword;
    jest.spyOn(passwords, 'hashPassword').mockImplementation(async (password) => {
      open.push(await openTransactions());
      return realHash(password);
    });

    expectDone(await confirmReset(reset), 204);

    expect(open).toEqual([[]]);
  });

  it('limits confirmations per IP address, counted before the body is validated', async () => {
    for (let i = 0; i < CONFIRM_IP_LIMIT.limit; i += 1) {
      expectFields(await api().post('/auth/password-reset/confirm').send({}), [
        'body.newPassword',
        'body.token',
      ]);
    }
    const from = logMark();
    expectLimited(await confirmReset(unknownToken()), CONFIRM_IP_LIMIT.windowSeconds);
    expect(logged('rate_limit.refused', from)).toMatchObject([
      { limit: 'auth.password-reset.confirm.ip' },
    ]);
  });
});

describe('sign-in against a reset (the user-row lock)', () => {
  it('a sign-in with the old password waits for the reset that holds the row, then gets 401', async () => {
    const { userId, email } = await account();
    const reset = await resetToken(email, userId);
    const barrier = useBarrier();
    const resetHolds = barrier.checkpoint('reset before COMMIT', 'beforeCommit', {
      label: 'auth.password-reset.confirm',
    });

    const confirming = confirmReset(reset).then((response) => response);
    await resetHolds.reached; // new hash written and every session revoked, not committed
    const holderPid = await idleInTransactionPid();

    const pending = signIn(email).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL

    resetHolds.release();
    expectDone(await confirming, 204);
    expectError(await pending, 'INVALID_CREDENTIALS', 401);
    expect(await liveSessions(userId)).toBe(0);
  });

  it('a reset that waits for a sign-in holding the row revokes the session that sign-in started', async () => {
    const { userId, email } = await account();
    const reset = await resetToken(email, userId);
    const barrier = useBarrier();
    const signInHolds = barrier.checkpoint('sign-in before COMMIT', 'beforeCommit', {
      label: 'auth.login',
    });

    const pending = signIn(email).then((response) => response);
    await signInHolds.reached; // the user row is held FOR SHARE, the session not committed
    const holderPid = await idleInTransactionPid();

    const confirming = confirmReset(reset).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL

    signInHolds.release();
    const signedIn = await pending;
    expectUser(signedIn, 200);
    const started = sessionTokenOf(signedIn);
    expectDone(await confirming, 204);
    expect(await isRevoked(started)).toBe(true);
    expectError(await api().get('/me').set('Cookie', cookie(started)), 'UNAUTHENTICATED', 401);
    expect(await liveSessions(userId)).toBe(0);
  });

  it('two resets of one user with different tokens queue on the user row: the second gets 400', async () => {
    const { userId, email } = await account();
    const first = await resetToken(email, userId);
    const second = await resetToken(email, userId);
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first reset before COMMIT', 'beforeCommit', {
      label: 'auth.password-reset.confirm',
    });

    const one = confirmReset(first).then((response) => response);
    await firstHolds.reached;
    const holderPid = await idleInTransactionPid();
    const two = confirmReset(second, 'fake-second-password-0007').then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]);

    const from = logMark();
    firstHolds.release();
    expectDone(await one, 204);
    expectError(await two, 'TOKEN_INVALID', 400); // the first reset consumed the user's other reset tokens; no deadlock
    expect(outcomes('auth.password-reset.confirm', from)).toEqual([
      { level: INFO, outcome: 'OK', userId },
      { level: WARN, outcome: 'TOKEN_INVALID', userId: null },
    ]);
    expectUser(await signIn(email, NEW_PASSWORD), 200);
  });
});

describe('logs', () => {
  it('writes one line per action with its event, an outcome code and the user ID', async () => {
    const from = logMark();
    const { userId, email } = await account();
    const googleOnly = await googleOnlyUser();
    const reset = await resetToken(email, userId);
    expectDone(await requestReset(googleOnly.email), 202);
    expectDone(await requestReset(fakeEmail()), 202);
    expectDone(await confirmReset(reset), 204);

    expect(outcomes('auth.password-reset.request', from)).toEqual([
      { level: INFO, outcome: 'OK', userId },
      { level: INFO, outcome: 'NOT_ISSUED', userId: null },
      { level: INFO, outcome: 'NOT_ISSUED', userId: null },
    ]);
    expect(outcomes('auth.password-reset.confirm', from)).toEqual([
      { level: INFO, outcome: 'OK', userId },
    ]);
  });

  it('writes the OK line of a confirmation only after COMMIT', async () => {
    const { userId, email } = await account();
    const reset = await resetToken(email, userId);
    const barrier = useBarrier();
    const holds = barrier.checkpoint('reset before COMMIT', 'beforeCommit', {
      label: 'auth.password-reset.confirm',
    });
    const from = logMark();
    const pending = confirmReset(reset).then((response) => response);
    await holds.reached;
    expect(logged('auth.password-reset.confirm', from)).toEqual([]);
    holds.release();
    expectDone(await pending, 204);
    expect(logged('auth.password-reset.confirm', from)).toHaveLength(1);
  });

  // Last in the file, so it reads the lines of every test above.
  it('holds no email address, password, token or cookie in any line', () => {
    expectNoSecretLogged();
  });
});
