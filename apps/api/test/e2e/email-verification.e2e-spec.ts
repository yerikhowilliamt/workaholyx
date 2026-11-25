// Email verification through the real AppModule on real PostgreSQL: the confirmation consumes a
// token derived from its row and marks the email verified (after which the guard admits the
// session on a verified-only route), one answer for every unusable token, a new token and its
// email job on request, earlier tokens still valid, the 409 for a verified email, both rate
// limits, and no email address or token in any log line.
import { errorEnvelopeSchema } from '@workaholyx/contracts';
import {
  account,
  accountState,
  api,
  bystander,
  cookie,
  emailJobsOf,
  expectDone,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expireToken,
  idleInTransactionPid,
  INFO,
  latestToken,
  lockWaiterPid,
  logged,
  logMark,
  markVerified,
  newSession,
  OTHER_ORIGIN,
  outcomes,
  PASSWORD,
  PUBLIC_ORIGIN,
  setupAccountsApp,
  testDb,
  tokensOf,
  unknownToken,
  useBarrier,
  useTransactionHooks,
  WARN,
} from '../support/accounts-app';
import { waitUntilBlocked } from '../support/barrier';

setupAccountsApp();

// The limits of this slice, written out here and not imported from the source.
const CONFIRM_IP_LIMIT = { limit: 30, windowSeconds: 600 };
const RESEND_ACCOUNT_LIMIT = { limit: 5, windowSeconds: 3600 };

function confirm(token: unknown): ReturnType<ReturnType<typeof api>['post']> {
  return api().post('/auth/email-verification/confirm').send({ token });
}

function resend(sessionToken: string): ReturnType<ReturnType<typeof api>['post']> {
  return api().post('/me/email-verification').set('Cookie', cookie(sessionToken));
}

interface UserState {
  verifiedAt: Date | null;
  updatedAt: Date;
}

async function userState(userId: string): Promise<UserState> {
  const [row] = await testDb().prisma.$queryRaw<UserState[]>`
    SELECT email_verified_at AS "verifiedAt", updated_at AS "updatedAt"
      FROM users WHERE id = ${userId}::uuid`;
  if (row === undefined) throw new Error('No user row.');
  return row;
}

async function consumed(tokenId: string): Promise<boolean> {
  const [row] = await testDb().prisma.$queryRaw<{ consumed: boolean }[]>`
    SELECT consumed_at IS NOT NULL AS consumed FROM auth_tokens WHERE id = ${tokenId}::uuid`;
  return row?.consumed ?? false;
}

/** Changes nothing: a verified-only route that answers 409 once the guard admits the session. */
function verifiedOnlyRoute(sessionToken: string): ReturnType<ReturnType<typeof api>['post']> {
  return api()
    .post('/me/password')
    .set('Cookie', cookie(sessionToken))
    .send({ newPassword: PASSWORD });
}

describe('POST /auth/email-verification/confirm', () => {
  it('confirms with no session: 204, verified in the database, then a verified-only route admits the session', async () => {
    const { userId, token } = await account();
    const other = await bystander();
    const [registered] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    if (registered === undefined) throw new Error('Registration issued no token.');
    expectError(await verifiedOnlyRoute(token), 'EMAIL_NOT_VERIFIED', 403);
    const before = await userState(userId);

    const response = await api()
      .post('/auth/email-verification/confirm')
      .set('Origin', PUBLIC_ORIGIN)
      .send({ token: registered.token });

    expectDone(response, 204);
    const after = await userState(userId);
    expect(after.verifiedAt).not.toBeNull();
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(await consumed(registered.id)).toBe(true);
    // The session that existed before the confirmation passes the guard now.
    expectError(await verifiedOnlyRoute(token), 'PASSWORD_ALREADY_SET', 409);
    expect(await accountState(other.userId)).toEqual(other.before); // only the token's owner
  });

  it('confirms one token once under concurrency: the second waits on the user row, then gets 400', async () => {
    const { userId } = await account();
    const [row] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first confirmation before COMMIT', 'beforeCommit', {
      label: 'auth.email-verification.confirm',
    });

    const first = confirm(row?.token).then((response) => response);
    await firstHolds.reached;
    const holderPid = await idleInTransactionPid();
    const second = confirm(row?.token).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL
    const from = logMark();

    firstHolds.release();
    expectDone(await first, 204);
    expectError(await second, 'TOKEN_INVALID', 400);
    expect(outcomes('auth.email-verification.confirm', from)).toEqual([
      { level: INFO, outcome: 'OK', userId },
      { level: WARN, outcome: 'TOKEN_INVALID', userId: null },
    ]);
  });

  it('locks the user row FOR UPDATE before it touches the token row', async () => {
    const { userId } = await account();
    const [row] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    const barrier = useBarrier();
    const locked = barrier.checkpoint('confirmation locked the user row', 'afterLock', {
      label: 'auth.email-verification.confirm',
      level: 'entity',
      table: 'users',
    });

    const pending = confirm(row?.token).then((response) => response);
    expect(await locked.reached).toMatchObject({ mode: 'UPDATE', ids: [userId] });
    // The token row is not locked yet: NOWAIT would fail at once if it were.
    const free = await testDb().prisma.$transaction(
      (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM auth_tokens WHERE id = ${row?.id ?? ''}::uuid FOR UPDATE NOWAIT`,
    );
    expect(free).toHaveLength(1);
    locked.release();
    expectDone(await pending, 204);
  });

  it('consumes a usable token of a verified email and keeps the first verification time', async () => {
    const { userId, token } = await account();
    const first = await latestToken(userId, 'EMAIL_VERIFICATION');
    expectDone(await resend(token), 202);
    const [, second] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    if (second === undefined) throw new Error('The resend issued no token.');
    expectDone(await confirm(first), 204);
    const verified = await userState(userId);
    const from = logMark();

    expectDone(await confirm(second.token), 204);

    expect(await userState(userId)).toEqual(verified);
    expect(await consumed(second.id)).toBe(true);
    expect(outcomes('auth.email-verification.confirm', from)).toEqual([
      { level: INFO, outcome: 'ALREADY_VERIFIED', userId },
    ]);
    expect(await confirm(second.token).then((r) => r.status)).toBe(400); // single use
  });

  it('gives one 400 TOKEN_INVALID for a second use, an expired, a reset and an unknown token', async () => {
    const used = await account();
    const usedToken = await latestToken(used.userId, 'EMAIL_VERIFICATION');
    expectDone(await confirm(usedToken), 204);

    const expired = await account();
    const expiredToken = await latestToken(expired.userId, 'EMAIL_VERIFICATION');
    await expireToken(expiredToken);

    const other = await account();
    expectDone(await api().post('/auth/password-reset').send({ email: other.email }), 202);
    const resetToken = await latestToken(other.userId, 'PASSWORD_RESET');

    const from = logMark();
    const answers = [
      await confirm(usedToken),
      await confirm(expiredToken),
      await confirm(resetToken),
      await confirm(unknownToken()),
    ];

    for (const response of answers) expectError(response, 'TOKEN_INVALID', 400);
    const bodies = answers.map((response) => errorEnvelopeSchema.parse(response.body));
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(bodies[0]?.errors).toHaveLength(1);
    expect((await userState(expired.userId)).verifiedAt).toBeNull();
    expect((await userState(other.userId)).verifiedAt).toBeNull();
    // The reset token was not consumed by the refused attempt.
    const [reset] = await tokensOf(other.userId, 'PASSWORD_RESET');
    expect(await consumed(reset?.id ?? '')).toBe(false);
    expect(outcomes('auth.email-verification.confirm', from)).toEqual(
      Array(4).fill({ level: WARN, outcome: 'TOKEN_INVALID', userId: null }),
    );
  });

  it('verifies nothing and writes no OK line when the transaction fails before COMMIT', async () => {
    const { userId } = await account();
    const [row] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.email-verification.confirm') {
          throw new Error('Forced failure before COMMIT');
        }
      },
    });
    const from = logMark();

    expectError(await confirm(row?.token), 'INTERNAL_ERROR', 500);

    expect((await userState(userId)).verifiedAt).toBeNull();
    expect(await consumed(row?.id ?? '')).toBe(false);
    expect(logged('auth.email-verification.confirm', from)).toEqual([]);
  });

  it('answers 400 VALIDATION_ERROR with the field path for a body that breaks the contract', async () => {
    expectFields(await api().post('/auth/email-verification/confirm').send({}), ['body.token']);
    expectFields(await confirm('A'.repeat(42)), ['body.token']);
    expectFields(await confirm(`${'A'.repeat(42)}+`), ['body.token']);
    expectFields(await confirm(12), ['body.token']);
    expectFields(
      await api()
        .post('/auth/email-verification/confirm')
        .send({ token: unknownToken(), extra: true }),
      ['body.extra'],
    );
  });

  it('answers 403 to a request from another origin and consumes nothing', async () => {
    const { userId } = await account();
    const [row] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    const response = await api()
      .post('/auth/email-verification/confirm')
      .set('Origin', OTHER_ORIGIN)
      .send({ token: row?.token });
    expectError(response, 'FORBIDDEN', 403);
    expect(await consumed(row?.id ?? '')).toBe(false);
  });

  it('limits confirmations per IP address, counted before the body is validated', async () => {
    for (let i = 0; i < CONFIRM_IP_LIMIT.limit; i += 1) {
      expectFields(await api().post('/auth/email-verification/confirm').send({}), ['body.token']);
    }
    const { userId } = await account();
    const token = await latestToken(userId, 'EMAIL_VERIFICATION');
    const from = logMark();

    expectLimited(await confirm(token), CONFIRM_IP_LIMIT.windowSeconds);

    expect((await userState(userId)).verifiedAt).toBeNull();
    expect(logged('rate_limit.refused', from)).toMatchObject([
      { limit: 'auth.email-verification.confirm.ip' },
    ]);
    expect(logged('auth.email-verification.confirm', from)).toEqual([]);
  });
});

describe('POST /me/email-verification', () => {
  it('issues a new token and its email job for an unverified session: 202 with no data', async () => {
    const { userId, token } = await account();

    const response = await api()
      .post('/me/email-verification')
      .set('Origin', PUBLIC_ORIGIN)
      .set('Cookie', cookie(token));

    expectDone(response, 202);
    const rows = await tokensOf(userId, 'EMAIL_VERIFICATION');
    expect(rows).toHaveLength(2);
    const jobs = await emailJobsOf(userId, 'EMAIL_VERIFICATION');
    expect(jobs).toHaveLength(2);
    expect(jobs[1]).toEqual({
      payload: { authTokenId: rows[1]?.id },
      idempotencyKey: `send-email:${rows[1]?.id ?? ''}`,
      maxAttempts: 8,
      lifetimeSeconds: 86_400,
    });
  });

  it('keeps every earlier token valid: the first token still confirms after a resend', async () => {
    const { userId, token } = await account();
    expectDone(await resend(token), 202);
    expectDone(await resend(token), 202);
    const [first, second, third] = await tokensOf(userId, 'EMAIL_VERIFICATION');

    expectDone(await confirm(first?.token), 204);

    expect((await userState(userId)).verifiedAt).not.toBeNull();
    expect(await consumed(second?.id ?? '')).toBe(false);
    expect(await consumed(third?.id ?? '')).toBe(false);
  });

  it('leaves no token, no job and no OK line when the transaction fails before COMMIT', async () => {
    const { userId, token } = await account();
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.email-verification.resend') {
          throw new Error('Forced failure before COMMIT');
        }
      },
    });
    const from = logMark();

    expectError(await resend(token), 'INTERNAL_ERROR', 500);

    expect(await tokensOf(userId, 'EMAIL_VERIFICATION')).toHaveLength(1);
    expect(await emailJobsOf(userId, 'EMAIL_VERIFICATION')).toHaveLength(1);
    expect(logged('auth.email-verification.resend', from)).toEqual([]);
  });

  it('answers 409 EMAIL_ALREADY_VERIFIED for a verified email and issues nothing', async () => {
    const { userId, token } = await account();
    await markVerified(userId);
    const from = logMark();

    expectError(await resend(token), 'EMAIL_ALREADY_VERIFIED', 409);

    expect(await tokensOf(userId, 'EMAIL_VERIFICATION')).toHaveLength(1);
    expect(await emailJobsOf(userId, 'EMAIL_VERIFICATION')).toHaveLength(1);
    expect(outcomes('auth.email-verification.resend', from)).toEqual([
      { level: WARN, outcome: 'EMAIL_ALREADY_VERIFIED', userId },
    ]);
  });

  it('answers 401 without a session', async () => {
    expectError(await api().post('/me/email-verification'), 'UNAUTHENTICATED', 401);
  });

  it('answers 403 to a request from another origin and issues nothing', async () => {
    const { userId, token } = await account();
    const response = await api()
      .post('/me/email-verification')
      .set('Origin', OTHER_ORIGIN)
      .set('Cookie', cookie(token));
    expectError(response, 'FORBIDDEN', 403);
    expect(await tokensOf(userId, 'EMAIL_VERIFICATION')).toHaveLength(1);
  });

  it('limits resends per account, across sessions and 409 answers included', async () => {
    const { userId, email, token } = await account();
    const other = await newSession(email);
    expectDone(await resend(token), 202);
    expectDone(await resend(other), 202);
    await markVerified(userId);
    for (let i = 2; i < RESEND_ACCOUNT_LIMIT.limit; i += 1) {
      expectError(await resend(i % 2 === 0 ? token : other), 'EMAIL_ALREADY_VERIFIED', 409);
    }
    const from = logMark();

    expectLimited(await resend(token), RESEND_ACCOUNT_LIMIT.windowSeconds);

    expect(logged('rate_limit.refused', from)).toMatchObject([
      { limit: 'me.email-verification.account' },
    ]);
    expect(logged('auth.email-verification.resend', from)).toEqual([]);
    // Another account has its own counter.
    expectDone(await resend((await account()).token), 202);
  });
});

describe('logs', () => {
  it('writes one line per action with its event, an outcome code and the user ID', async () => {
    const from = logMark();
    const { userId, token } = await account();
    expectDone(await resend(token), 202);
    expectDone(await confirm(await latestToken(userId, 'EMAIL_VERIFICATION')), 204);

    expect(outcomes('auth.email-verification.resend', from)).toEqual([
      { level: INFO, outcome: 'OK', userId },
    ]);
    expect(outcomes('auth.email-verification.confirm', from)).toEqual([
      { level: INFO, outcome: 'OK', userId },
    ]);
  });

  // Last in the file, so it reads the lines of every test above.
  it('holds no email address, password, token or cookie in any line', () => {
    expectNoSecretLogged();
  });
});
