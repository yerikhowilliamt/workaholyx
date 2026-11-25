// Changing and adding a password through the real AppModule on real PostgreSQL: the current
// password, the user's reset tokens consumed, the other sessions revoked and the current one kept, the 409 answers, the verified
// email the routes require, the shared per-account limit, the user-row lock every credential
// change takes (a concurrent change and reset, two concurrent additions, sign-in against a change
// in both directions, each shown waiting in PostgreSQL), and no secret in any log line.
import * as passwords from '../../src/modules/identity/passwords';
import {
  account,
  accountState,
  api,
  bystander,
  cookie,
  credentialOf,
  expectDone,
  expectError,
  expectFields,
  expectLimited,
  expectNoSecretLogged,
  expectUser,
  expireToken,
  extraSession,
  googleOnlyUser,
  idleInTransactionPid,
  INFO,
  isRevoked,
  latestToken,
  liveSessions,
  lockWaiterPid,
  logged,
  logMark,
  NEW_PASSWORD,
  newSession,
  OTHER_ORIGIN,
  OTHER_PASSWORD,
  openTransactions,
  outcomes,
  PASSWORD,
  PUBLIC_ORIGIN,
  sessionTokenOf,
  setupAccountsApp,
  signIn,
  testDb,
  tokensOf,
  useBarrier,
  useTransactionHooks,
  verifiedAccount,
  WARN,
  WRONG_PASSWORD,
} from '../support/accounts-app';
import { waitUntilBlocked } from '../support/barrier';

setupAccountsApp();

// The limit of this slice, written out here and not imported from the source.
const PASSWORD_ACCOUNT_LIMIT = { limit: 10, windowSeconds: 3600 };
const RESET_PASSWORD = 'fake-reset-password-0008';

function change(
  sessionToken: string,
  currentPassword: unknown = PASSWORD,
  newPassword: unknown = NEW_PASSWORD,
): ReturnType<ReturnType<typeof api>['put']> {
  return api()
    .put('/me/password')
    .set('Cookie', cookie(sessionToken))
    .send({ currentPassword, newPassword });
}

function add(
  sessionToken: string,
  newPassword: unknown = NEW_PASSWORD,
): ReturnType<ReturnType<typeof api>['post']> {
  return api().post('/me/password').set('Cookie', cookie(sessionToken)).send({ newPassword });
}

async function me(sessionToken: string): Promise<ReturnType<typeof expectUser>> {
  return expectUser(await api().get('/me').set('Cookie', cookie(sessionToken)), 200);
}

/** Whether each token row is consumed, in the order given. */
async function consumedOf(ids: (string | undefined)[]): Promise<boolean[]> {
  const rows = await testDb().prisma.$queryRaw<{ id: string; consumed: boolean }[]>`
    SELECT id, consumed_at IS NOT NULL AS consumed FROM auth_tokens
     WHERE id = ANY(${ids.map((id) => id ?? '')}::uuid[])`;
  return ids.map((id) => rows.find((row) => row.id === id)?.consumed ?? false);
}

async function setRequiresReset(userId: string): Promise<void> {
  await testDb().prisma.$executeRaw`
    UPDATE password_credentials SET requires_reset = true WHERE user_id = ${userId}::uuid`;
}

describe('PUT /me/password', () => {
  it('changes the password: 204, keeps the current session and revokes the others', async () => {
    const { userId, email, token } = await verifiedAccount();
    const other = await newSession(email);
    const third = await newSession(email);
    const bystanding = await bystander();

    const response = await api()
      .put('/me/password')
      .set('Origin', PUBLIC_ORIGIN)
      .set('Cookie', cookie(token))
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

    expectDone(response, 204);
    expect(await isRevoked(token)).toBe(false);
    expect(await isRevoked(other)).toBe(true);
    expect(await isRevoked(third)).toBe(true);
    expect(await liveSessions(userId)).toBe(1);
    expect((await me(token)).id).toBe(userId);
    expectError(await api().get('/me').set('Cookie', cookie(other)), 'UNAUTHENTICATED', 401);
    expectError(await signIn(email), 'INVALID_CREDENTIALS', 401);
    expectUser(await signIn(email, NEW_PASSWORD), 200);
    // Only the signed-in user's rows change.
    expect(await accountState(bystanding.userId)).toEqual(bystanding.before);
  });

  it('changes nothing when the transaction fails before COMMIT', async () => {
    const { userId, email, token } = await verifiedAccount();
    const other = await newSession(email);
    expectDone(await api().post('/auth/password-reset').send({ email }), 202);
    const [reset] = await tokensOf(userId, 'PASSWORD_RESET');
    const before = await accountState(userId);
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.password.change') throw new Error('Forced failure before COMMIT');
      },
    });
    const from = logMark();

    expectError(await change(token), 'INTERNAL_ERROR', 500);

    expect(await accountState(userId)).toEqual(before);
    expect(await isRevoked(other)).toBe(false);
    expect(await consumedOf([reset?.id])).toEqual([false]);
    expect(logged('auth.password.change', from)).toEqual([]);
  });

  it("consumes the user's usable reset tokens, so a reset link asked for earlier no longer works", async () => {
    const { userId, email, token } = await verifiedAccount();
    expectDone(await api().post('/auth/password-reset').send({ email }), 202);
    expectDone(await api().post('/auth/password-reset').send({ email }), 202);
    const [first, second] = await tokensOf(userId, 'PASSWORD_RESET');
    const [verification] = await tokensOf(userId, 'EMAIL_VERIFICATION');
    await expireToken(first?.token ?? '');
    const other = await verifiedAccount();
    expectDone(await api().post('/auth/password-reset').send({ email: other.email }), 202);
    const [othersToken] = await tokensOf(other.userId, 'PASSWORD_RESET');

    expectDone(await change(token), 204);

    expect(await consumedOf([first?.id, second?.id, verification?.id, othersToken?.id])).toEqual([
      false, // expired, never used
      true,
      false, // another purpose
      false, // another user
    ]);
    const response = await api()
      .post('/auth/password-reset/confirm')
      .send({ token: second?.token, newPassword: RESET_PASSWORD });
    expectError(response, 'TOKEN_INVALID', 400);
    expectUser(await signIn(email, NEW_PASSWORD), 200);
  });

  it('locks the user row before it touches a reset token row', async () => {
    const { userId, email, token } = await verifiedAccount();
    expectDone(await api().post('/auth/password-reset').send({ email }), 202);
    const [reset] = await tokensOf(userId, 'PASSWORD_RESET');
    const barrier = useBarrier();
    const locked = barrier.checkpoint('change locked the user row', 'afterLock', {
      label: 'auth.password.change',
      level: 'entity',
      table: 'users',
    });

    const pending = change(token).then((response) => response);
    await locked.reached;
    // The token row is not locked yet: NOWAIT would fail at once if it were.
    const free = await testDb().prisma.$transaction(
      (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM auth_tokens WHERE id = ${reset?.id ?? ''}::uuid FOR UPDATE NOWAIT`,
    );
    expect(free).toHaveLength(1);
    locked.release();
    expectDone(await pending, 204);
  });

  it('consumes no reset token when the change is refused', async () => {
    const { userId, email, token } = await verifiedAccount();
    expectDone(await api().post('/auth/password-reset').send({ email }), 202);
    const [reset] = await tokensOf(userId, 'PASSWORD_RESET');

    expectError(await change(token, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);

    expect(await consumedOf([reset?.id])).toEqual([false]);
  });

  it('answers 401 INVALID_CREDENTIALS for a wrong current password and changes nothing', async () => {
    const { userId, email, token } = await verifiedAccount();
    const other = await newSession(email);
    const stored = await credentialOf(userId);

    expectError(await change(token, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);

    expect(await credentialOf(userId)).toEqual(stored);
    expect(await isRevoked(other)).toBe(false);
    expect(await isRevoked(token)).toBe(false); // the request's own session stays signed in
  });

  it('answers 409 PASSWORD_NOT_SET for an account without a password', async () => {
    const { userId, token } = await googleOnlyUser();
    expectError(await change(token), 'PASSWORD_NOT_SET', 409);
    expect(await credentialOf(userId)).toBeUndefined();
  });

  it('answers 403 PASSWORD_RESET_REQUIRED only after a correct current password, and changes nothing', async () => {
    const { userId, email, token } = await verifiedAccount();
    const other = await newSession(email);
    await setRequiresReset(userId);
    const stored = await credentialOf(userId);

    expectError(await change(token, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
    expectError(await change(token), 'PASSWORD_RESET_REQUIRED', 403);

    expect(await credentialOf(userId)).toEqual(stored);
    expect(await isRevoked(other)).toBe(false);
  });

  it('answers 400 with the path of every failed field', async () => {
    const { token } = await verifiedAccount();
    expectFields(await change(token, '', 'short'), ['body.currentPassword', 'body.newPassword']);
    expectFields(await api().put('/me/password').set('Cookie', cookie(token)).send({}), [
      'body.currentPassword',
      'body.newPassword',
    ]);
    expectFields(
      await api()
        .put('/me/password')
        .set('Cookie', cookie(token))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, extra: 1 }),
      ['body.extra'],
    );
  });
});

describe('POST /me/password', () => {
  it('adds a password to a Google-only account: 204, then the password signs in', async () => {
    const { userId, email, token } = await googleOnlyUser();
    const other = await extraSession(userId);

    const response = await api()
      .post('/me/password')
      .set('Origin', PUBLIC_ORIGIN)
      .set('Cookie', cookie(token))
      .send({ newPassword: NEW_PASSWORD });

    expectDone(response, 204);
    expect(await credentialOf(userId)).toEqual({
      passwordHash: expect.stringMatching(/^\$argon2id\$/) as string,
      requiresReset: false,
    });
    // Adding a password revokes no session: neither the request's nor another one.
    expect(await isRevoked(token)).toBe(false);
    expect(await isRevoked(other)).toBe(false);
    expect(await liveSessions(userId)).toBe(2);
    expect(await me(token)).toMatchObject({ hasPassword: true, googleLinked: true });
    const signedIn = await signIn(email, NEW_PASSWORD);
    expect(expectUser(signedIn, 200).id).toBe(userId);
    sessionTokenOf(signedIn);
  });

  it('leaves no credential and no OK line when the transaction fails before COMMIT', async () => {
    const { userId, token } = await googleOnlyUser();
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === 'auth.password.add') throw new Error('Forced failure before COMMIT');
      },
    });
    const from = logMark();

    expectError(await add(token), 'INTERNAL_ERROR', 500);

    expect(await credentialOf(userId)).toBeUndefined();
    expect(logged('auth.password.add', from)).toEqual([]);
  });

  it('answers 409 PASSWORD_ALREADY_SET for an account with a password, without hashing', async () => {
    const { userId, token } = await verifiedAccount();
    const stored = await credentialOf(userId);
    const hash = jest.spyOn(passwords, 'hashPassword');

    expectError(await add(token), 'PASSWORD_ALREADY_SET', 409);

    expect(hash).not.toHaveBeenCalled();
    expect(await credentialOf(userId)).toEqual(stored);
  });

  it('answers 400 with the path of every failed field', async () => {
    const { token } = await googleOnlyUser();
    expectFields(await add(token, 'short'), ['body.newPassword']);
    expectFields(
      await api()
        .post('/me/password')
        .set('Cookie', cookie(token))
        .send({ newPassword: NEW_PASSWORD, extra: true }),
      ['body.extra'],
    );
  });
});

describe('access to both routes', () => {
  it('answers 403 EMAIL_NOT_VERIFIED to an unverified session', async () => {
    const { userId, token } = await account();
    const stored = await credentialOf(userId);
    expectError(await change(token), 'EMAIL_NOT_VERIFIED', 403);
    expectError(await add(token), 'EMAIL_NOT_VERIFIED', 403);
    expect(await credentialOf(userId)).toEqual(stored);
  });

  it('answers 401 without a session', async () => {
    expectError(
      await api()
        .put('/me/password')
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      'UNAUTHENTICATED',
      401,
    );
    expectError(
      await api().post('/me/password').send({ newPassword: NEW_PASSWORD }),
      'UNAUTHENTICATED',
      401,
    );
  });

  it('answers 403 to a request from another origin and changes nothing', async () => {
    const { userId, token } = await verifiedAccount();
    const google = await googleOnlyUser();
    const stored = await credentialOf(userId);
    expectError(await change(token).set('Origin', OTHER_ORIGIN), 'FORBIDDEN', 403);
    expectError(await add(google.token).set('Origin', OTHER_ORIGIN), 'FORBIDDEN', 403);
    expect(await credentialOf(userId)).toEqual(stored);
    expect(await credentialOf(google.userId)).toBeUndefined();
  });

  it('limits both routes per account with one counter, refusals and invalid bodies included', async () => {
    const { userId, email, token } = await verifiedAccount();
    const other = await newSession(email);
    const stored = await credentialOf(userId);
    for (let i = 0; i < PASSWORD_ACCOUNT_LIMIT.limit; i += 1) {
      if (i % 3 === 0) expectError(await change(token, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
      else if (i % 3 === 1) expectError(await add(other), 'PASSWORD_ALREADY_SET', 409);
      else expectFields(await add(token, 'short'), ['body.newPassword']);
    }
    const from = logMark();

    expectLimited(await change(other), PASSWORD_ACCOUNT_LIMIT.windowSeconds);
    expectLimited(await add(token), PASSWORD_ACCOUNT_LIMIT.windowSeconds);

    expect(await credentialOf(userId)).toEqual(stored);
    expect(logged('rate_limit.refused', from)).toMatchObject([
      { limit: 'me.password.account' },
      { limit: 'me.password.account' },
    ]);
    expect(logged('auth.password.change', from)).toEqual([]);
    // Another account has its own counter.
    expectDone(await change((await verifiedAccount()).token), 204);
  });

  it.each([
    ['change', 'auth.password.change'],
    ['add', 'auth.password.add'],
  ] as const)('%s locks the user row FOR UPDATE', async (route, label) => {
    const target = route === 'change' ? await verifiedAccount() : await googleOnlyUser();
    const barrier = useBarrier();
    const locked = barrier.checkpoint('the route locked the user row', 'afterLock', {
      label,
      level: 'entity',
      table: 'users',
    });

    const pending = (route === 'change' ? change(target.token) : add(target.token)).then(
      (response) => response,
    );

    expect(await locked.reached).toMatchObject({
      mode: 'UPDATE',
      ids: [target.userId],
      lockedIds: [target.userId],
    });
    locked.release();
    expectDone(await pending, 204);
  });

  it('verifies and hashes with no transaction open', async () => {
    const open: string[][] = [];
    const realHash = passwords.hashPassword;
    const realVerify = passwords.verifyPassword;
    const { token } = await verifiedAccount();
    const google = await googleOnlyUser();
    jest.spyOn(passwords, 'hashPassword').mockImplementation(async (password) => {
      open.push(await openTransactions());
      return realHash(password);
    });
    jest.spyOn(passwords, 'verifyPassword').mockImplementation(async (stored, password) => {
      open.push(await openTransactions());
      return realVerify(stored, password);
    });

    expectDone(await change(token), 204);
    expectDone(await add(google.token), 204);

    // One verification and one hash for the change, one hash for the addition.
    expect(open).toEqual([[], [], []]);
  });
});

describe('concurrent credential changes of one user (the user-row lock)', () => {
  /** A reset token for `email`, asked for through the API. */
  async function resetTokenOf(email: string, userId: string): Promise<string> {
    expectDone(await api().post('/auth/password-reset').send({ email }), 202);
    return latestToken(userId, 'PASSWORD_RESET');
  }

  function confirmReset(token: string): ReturnType<ReturnType<typeof api>['post']> {
    return api().post('/auth/password-reset/confirm').send({ token, newPassword: RESET_PASSWORD });
  }

  it('a reset that waits for a change gets 400: the change consumed its token, the change hash remains', async () => {
    const { userId, email, token } = await verifiedAccount();
    const reset = await resetTokenOf(email, userId);
    const barrier = useBarrier();
    const changeHolds = barrier.checkpoint('change before COMMIT', 'beforeCommit', {
      label: 'auth.password.change',
    });

    const changing = change(token).then((response) => response);
    await changeHolds.reached;
    const holderPid = await idleInTransactionPid();
    const resetting = confirmReset(reset).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]); // proof from PostgreSQL

    const from = logMark();
    changeHolds.release();
    expectDone(await changing, 204);
    expectError(await resetting, 'TOKEN_INVALID', 400);
    expect(outcomes('auth.password-reset.confirm', from)).toEqual([
      { level: WARN, outcome: 'TOKEN_INVALID', userId: null },
    ]);
    // The reset read its token again under the lock and found it consumed by the change.
    expect(await isRevoked(token)).toBe(false);
    expect(await liveSessions(userId)).toBe(1);
    expectError(await signIn(email, RESET_PASSWORD), 'INVALID_CREDENTIALS', 401);
    expectUser(await signIn(email, NEW_PASSWORD), 200);
  });

  it('a change that waits for a reset is verified again and gets 401: the reset hash remains', async () => {
    const { userId, email, token } = await verifiedAccount();
    const reset = await resetTokenOf(email, userId);
    const barrier = useBarrier();
    const resetHolds = barrier.checkpoint('reset before COMMIT', 'beforeCommit', {
      label: 'auth.password-reset.confirm',
    });

    const resetting = confirmReset(reset).then((response) => response);
    await resetHolds.reached;
    const holderPid = await idleInTransactionPid();
    // The current password is correct when the change is sent and verified.
    const changing = change(token).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]);

    resetHolds.release();
    expectDone(await resetting, 204);
    expectError(await changing, 'INVALID_CREDENTIALS', 401);
    expect(await liveSessions(userId)).toBe(0);
    expectError(await signIn(email, NEW_PASSWORD), 'INVALID_CREDENTIALS', 401);
    expectUser(await signIn(email, RESET_PASSWORD), 200);
  });

  it('two additions for one account: the second waits, then gets 409, and one credential remains', async () => {
    const { userId, email, token } = await googleOnlyUser();
    const barrier = useBarrier();
    const firstHolds = barrier.checkpoint('first addition before COMMIT', 'beforeCommit', {
      label: 'auth.password.add',
    });

    const first = add(token, NEW_PASSWORD).then((response) => response);
    await firstHolds.reached;
    const holderPid = await idleInTransactionPid();
    const second = add(token, OTHER_PASSWORD).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]);

    firstHolds.release();
    expectDone(await first, 204);
    expectError(await second, 'PASSWORD_ALREADY_SET', 409);
    const [row] = await testDb().prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM password_credentials WHERE user_id = ${userId}::uuid`;
    expect(row?.count).toBe(1);
    expectUser(await signIn(email, NEW_PASSWORD), 200);
    expectError(await signIn(email, OTHER_PASSWORD), 'INVALID_CREDENTIALS', 401);
  });

  it('a sign-in with the old password waits for the change that holds the row, then gets 401', async () => {
    const { email, token } = await verifiedAccount();
    const barrier = useBarrier();
    const changeHolds = barrier.checkpoint('change before COMMIT', 'beforeCommit', {
      label: 'auth.password.change',
    });

    const changing = change(token).then((response) => response);
    await changeHolds.reached;
    const holderPid = await idleInTransactionPid();
    const pending = signIn(email).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]);

    changeHolds.release();
    expectDone(await changing, 204);
    expectError(await pending, 'INVALID_CREDENTIALS', 401);
  });

  it('a change that waits for a sign-in holding the row revokes the session that sign-in started', async () => {
    const { userId, email, token } = await verifiedAccount();
    const barrier = useBarrier();
    const signInHolds = barrier.checkpoint('sign-in before COMMIT', 'beforeCommit', {
      label: 'auth.login',
    });

    const pending = signIn(email).then((response) => response);
    await signInHolds.reached;
    const holderPid = await idleInTransactionPid();
    const changing = change(token).then((response) => response);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([holderPid]);

    signInHolds.release();
    const signedIn = await pending;
    expectUser(signedIn, 200);
    const started = sessionTokenOf(signedIn);
    expectDone(await changing, 204);
    expect(await isRevoked(started)).toBe(true);
    expectError(await api().get('/me').set('Cookie', cookie(started)), 'UNAUTHENTICATED', 401);
    expect(await isRevoked(token)).toBe(false);
    expect(await liveSessions(userId)).toBe(1);
  });
});

describe('logs', () => {
  it('writes one line per action with its event, an outcome code and the user ID', async () => {
    const from = logMark();
    const { userId, token } = await verifiedAccount();
    const google = await googleOnlyUser();
    expectError(await change(token, WRONG_PASSWORD), 'INVALID_CREDENTIALS', 401);
    expectError(await change(google.token), 'PASSWORD_NOT_SET', 409);
    expectError(await add(token), 'PASSWORD_ALREADY_SET', 409);
    expectDone(await change(token), 204);
    expectDone(await add(google.token), 204);
    await setRequiresReset(userId);
    expectError(await change(token, NEW_PASSWORD, OTHER_PASSWORD), 'PASSWORD_RESET_REQUIRED', 403);

    expect(outcomes('auth.password.change', from)).toEqual([
      { level: WARN, outcome: 'INVALID_CREDENTIALS', userId },
      { level: WARN, outcome: 'PASSWORD_NOT_SET', userId: google.userId },
      { level: INFO, outcome: 'OK', userId },
      { level: WARN, outcome: 'PASSWORD_RESET_REQUIRED', userId },
    ]);
    expect(outcomes('auth.password.add', from)).toEqual([
      { level: WARN, outcome: 'PASSWORD_ALREADY_SET', userId },
      { level: INFO, outcome: 'OK', userId: google.userId },
    ]);
  });

  it('writes the OK line of a change only after COMMIT', async () => {
    const { token } = await verifiedAccount();
    const barrier = useBarrier();
    const holds = barrier.checkpoint('change before COMMIT', 'beforeCommit', {
      label: 'auth.password.change',
    });
    const from = logMark();
    const pending = change(token).then((response) => response);
    await holds.reached;
    expect(logged('auth.password.change', from)).toEqual([]);
    holds.release();
    expectDone(await pending, 204);
    expect(logged('auth.password.change', from)).toHaveLength(1);
  });

  // Last in the file, so it reads the lines of every test above.
  it('holds no email address, password, token or cookie in any line', () => {
    expectNoSecretLogged();
  });
});
