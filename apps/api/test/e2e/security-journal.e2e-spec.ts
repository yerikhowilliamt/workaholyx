// The security journal at every command that removes or changes access (System Design §5.4.4),
// through the real AppModule on real PostgreSQL and the Compose MinIO. Each command writes one
// entry per episode or session it ended, suspended or revoked, after its COMMIT, read back from
// the operations bucket: an organization removal or departure one per episode of its cascade, a
// deactivation one at either scope, a reviewer revocation, a password change with the other
// sessions it revoked, a password reset with every session it revoked, a Google link (its session
// rotation is no event), a sign-out. A grant writes nothing. Every call site in a transaction is
// proven both ways: another connection sees its change when each entry is written, and a failure
// injected just before its COMMIT leaves no entry and no change. Against a provider that never
// answers, every command waits one 2 s limit for all its entries before it answers. A put
// that fails (fault injection at the storage adapter) leaves the answer as it was, one
// `security_journal.write_failed` line per entry naming its type, and no second put. No entry holds
// a secret, a hash or a token: only its type, its time and UUIDs.
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { googleLinkStartSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { OperationsStorage, StorageUnavailable } from '../../src/common/storage/storage.service';
import { AccountsService } from '../../src/modules/identity/accounts.service';
import { insertWorkspaceMembership } from '../support/fixtures';
import {
  accept,
  account,
  activeWorkspace,
  actorIn,
  api,
  appGet,
  as,
  cookie,
  expectAcceptance,
  expectDone,
  expectError,
  expectInvitation,
  expectMember,
  expectUser,
  expectWorkspaceMember,
  extraSession,
  fixtureClient,
  googleOnlyUser,
  gmailAddress,
  googleIdToken,
  isRevoked,
  latestToken,
  logged,
  logMark,
  NEW_PASSWORD,
  ownedOrganization,
  ownedWorkspace,
  PASSWORD,
  recordSecret,
  sessionTokenOf,
  setupGovernanceApp,
  signIn,
  testDb,
  tokenOfInvitation,
  unknownToken,
  useTransactionHooks,
  verifiedAccount,
  verifierOf,
  WRONG_PASSWORD,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

setupGovernanceApp({ google: true });

const BUCKET = process.env.S3_BUCKET_OPERATIONS ?? '';
const PREFIX = 'security-journal/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// The fields an entry of System Design §5.4.4 may hold, written out here and not imported.
const ID_FIELDS = ['userId', 'organizationId', 'workspaceId', 'membershipId', 'sessionId'];
const TYPES = [
  'MEMBERSHIP_ENDED',
  'MEMBERSHIP_DEACTIVATED',
  'REVIEWER_REVOKED',
  'PASSWORD_CHANGED',
  'PASSWORD_RESET',
  'GOOGLE_LINKED',
  'SESSION_REVOKED',
];

const startEnvelope = successEnvelopeSchema(googleLinkStartSchema);
const operations = (): OperationsStorage => appGet(OperationsStorage);
const written: { key: string; versionId: string }[] = [];

type Entry = Record<string, string>;

/**
 * Records every journal put from now on and lets it through to MinIO; `during` runs inside each
 * journal put, before it is sent, to see what another connection sees at that moment.
 */
function journalPuts(during?: () => Promise<void>): string[] {
  const keys: string[] = [];
  const real = operations().put.bind(operations());
  jest.spyOn(operations(), 'put').mockImplementation(async (key, ...rest) => {
    if (key.startsWith(PREFIX)) {
      keys.push(key);
      await during?.();
    }
    return real(key, ...rest);
  });
  return keys;
}

/** The stored entries of `keys`, each checked to hold its type, its time and UUIDs only. */
async function entries(keys: readonly string[]): Promise<{ entry: Entry; text: string }[]> {
  return Promise.all(
    keys.map(async (key) => {
      const answer = await appGet(S3Client).send(
        new GetObjectCommand({ Bucket: BUCKET, Key: key }),
      );
      if (answer.VersionId !== undefined) written.push({ key, versionId: answer.VersionId });
      const text = (await answer.Body?.transformToString()) ?? '';
      const entry = JSON.parse(text) as Entry;
      const { type, occurredAt, ...ids } = entry;
      expect(TYPES).toContain(type);
      expect(occurredAt).toMatch(ISO_TIME);
      for (const [field, value] of Object.entries(ids)) {
        expect(ID_FIELDS).toContain(field);
        expect(value).toMatch(UUID);
      }
      return { entry, text };
    }),
  );
}

/** The entries of `keys` without their time, sorted, to compare with the expected events. */
async function events(keys: readonly string[]): Promise<Entry[]> {
  const read = await entries(keys);
  return read
    .map(({ entry }) => {
      const shape = { ...entry };
      delete shape.occurredAt;
      return shape;
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

const sorted = (list: Entry[]): Entry[] =>
  [...list].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

async function sessionIdOf(token: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM sessions WHERE token_verifier = ${verifierOf(token)}`;
  if (row === undefined) throw new Error('No session row for this token.');
  return row.id;
}

/** A current workspace episode of `userId` in a new workspace of the organization. */
async function workspaceEpisode(
  organizationId: string,
  creatorId: string,
  userId: string,
  organizationMembershipId: string,
  role: 'MEMBER' | 'OWNER' = 'MEMBER',
): Promise<{ workspaceId: string; membershipId: string }> {
  const workspaceId = await workspaceIn(organizationId, creatorId);
  const membershipId = await insertWorkspaceMembership(fixtureClient(), {
    workspaceId,
    organizationId,
    userId,
    organizationMembershipId,
    role,
  });
  return { workspaceId, membershipId };
}

/** An organization with its owner and a MEMBER holding a MEMBER episode in two workspaces. */
async function memberWithWorkspaces() {
  const { owner, organization } = await ownedOrganization();
  const member = await actorIn(organization.id, 'member');
  const episodeId = member.episodeId ?? '';
  const workspaces = [
    await workspaceEpisode(organization.id, owner.userId, member.userId, episodeId),
    await workspaceEpisode(organization.id, owner.userId, member.userId, episodeId),
  ];
  return { owner, organizationId: organization.id, member, episodeId, workspaces };
}

afterAll(async () => {
  for (const { key, versionId } of written) {
    await appGet(S3Client).send(
      new DeleteObjectCommand({ Bucket: BUCKET, Key: key, VersionId: versionId }),
    );
  }
});

describe('organization scope', () => {
  it('a removal writes one MEMBERSHIP_ENDED per episode it ended, after its COMMIT', async () => {
    const { owner, organizationId, member, episodeId, workspaces } = await memberWithWorkspaces();
    const seen: string[] = [];
    const keys = journalPuts(async () => {
      const [row] = await testDb().prisma.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM organization_memberships WHERE id = ${episodeId}::uuid`;
      seen.push(row?.status ?? 'none');
    });

    const response = await as(owner.token).post(
      `/organizations/${organizationId}/members/${episodeId}/remove`,
    );

    expect(expectMember(response)).toMatchObject({ id: episodeId, status: 'ENDED' });
    // Another connection already sees the ended episode when each entry is written.
    expect(seen).toEqual(['ENDED', 'ENDED', 'ENDED']);
    expect(await events(keys)).toEqual(
      sorted([
        {
          type: 'MEMBERSHIP_ENDED',
          userId: member.userId,
          organizationId,
          membershipId: episodeId,
        },
        ...workspaces.map(({ workspaceId, membershipId }) => ({
          type: 'MEMBERSHIP_ENDED',
          userId: member.userId,
          organizationId,
          workspaceId,
          membershipId,
        })),
      ]),
    );
  });

  it('a departure writes one MEMBERSHIP_ENDED per episode it ended', async () => {
    const { organizationId, member, episodeId, workspaces } = await memberWithWorkspaces();
    const keys = journalPuts();

    expectDone(await as(member.token).post(`/organizations/${organizationId}/leave`), 204);

    expect(await events(keys)).toEqual(
      sorted([
        {
          type: 'MEMBERSHIP_ENDED',
          userId: member.userId,
          organizationId,
          membershipId: episodeId,
        },
        ...workspaces.map(({ workspaceId, membershipId }) => ({
          type: 'MEMBERSHIP_ENDED',
          userId: member.userId,
          organizationId,
          workspaceId,
          membershipId,
        })),
      ]),
    );
  });

  it('a deactivation writes one MEMBERSHIP_DEACTIVATED for the organization episode only', async () => {
    const { owner, organizationId, member, episodeId } = await memberWithWorkspaces();
    const keys = journalPuts();

    const response = await as(owner.token).post(
      `/organizations/${organizationId}/members/${episodeId}/deactivate`,
    );

    expect(expectMember(response)).toMatchObject({ status: 'DEACTIVATED' });
    expect(await events(keys)).toEqual([
      {
        type: 'MEMBERSHIP_DEACTIVATED',
        userId: member.userId,
        organizationId,
        membershipId: episodeId,
      },
    ]);
  });
});

describe('workspace scope', () => {
  it.each(['remove', 'deactivate'] as const)(
    'a %s writes one event for the workspace episode',
    async (command) => {
      const { organizationId, workspaceId, owner } = await ownedWorkspace();
      const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
      const membershipId = member.workspaceEpisodeId ?? '';
      const keys = journalPuts();

      expectWorkspaceMember(
        await as(owner.token).post(`/workspaces/${workspaceId}/members/${membershipId}/${command}`),
      );

      expect(await events(keys)).toEqual([
        {
          type: command === 'remove' ? 'MEMBERSHIP_ENDED' : 'MEMBERSHIP_DEACTIVATED',
          userId: member.userId,
          organizationId,
          workspaceId,
          membershipId,
        },
      ]);
    },
  );

  it('a departure writes one MEMBERSHIP_ENDED for the workspace episode', async () => {
    const { organizationId, workspaceId } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const keys = journalPuts();

    expectDone(await as(member.token).post(`/workspaces/${workspaceId}/leave`), 204);

    expect(await events(keys)).toEqual([
      {
        type: 'MEMBERSHIP_ENDED',
        userId: member.userId,
        organizationId,
        workspaceId,
        membershipId: member.workspaceEpisodeId ?? '',
      },
    ]);
  });

  it('a reviewer revocation writes REVIEWER_REVOKED, and the grant before it nothing', async () => {
    const { organizationId, workspaceId, owner } = await ownedWorkspace();
    const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
    const membershipId = member.workspaceEpisodeId ?? '';
    const path = `/workspaces/${workspaceId}/members/${membershipId}`;
    const keys = journalPuts();

    expect((await as(owner.token).post(`${path}/grant-reviewer`)).status).toBe(200);
    expect(keys).toEqual([]);
    expect((await as(owner.token).post(`${path}/revoke-reviewer`)).status).toBe(200);

    expect(await events(keys)).toEqual([
      {
        type: 'REVIEWER_REVOKED',
        userId: member.userId,
        organizationId,
        workspaceId,
        membershipId,
      },
    ]);
  });
});

describe('credentials and sessions', () => {
  it('a password change writes PASSWORD_CHANGED and one SESSION_REVOKED per other session', async () => {
    const { userId, token } = await verifiedAccount();
    const others = [await extraSession(userId), await extraSession(userId)];
    const otherIds = await Promise.all(others.map(sessionIdOf));
    const keys = journalPuts();

    expectDone(
      await api()
        .put('/me/password')
        .set('Cookie', cookie(token))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      204,
    );

    expect(await events(keys)).toEqual(
      sorted([
        { type: 'PASSWORD_CHANGED', userId },
        ...otherIds.map((sessionId) => ({ type: 'SESSION_REVOKED', userId, sessionId })),
      ]),
    );
    const [credential] = await testDb().prisma.$queryRaw<{ hash: string }[]>`
      SELECT password_hash AS hash FROM password_credentials WHERE user_id = ${userId}::uuid`;
    const hash = credential?.hash ?? '';
    expect(hash).toMatch(/^\$argon2id\$/);
    const texts = (await entries(keys)).map(({ text }) => text).join('\n');
    for (const secret of [PASSWORD, NEW_PASSWORD, hash, token, ...others]) {
      expect(texts).not.toContain(secret);
    }
  });

  it('a password reset writes PASSWORD_RESET and one SESSION_REVOKED per session it revoked', async () => {
    const { userId, email, token } = await account();
    const other = await extraSession(userId);
    const sessionIds = [await sessionIdOf(token), await sessionIdOf(other)];
    expectDone(await api().post('/auth/password-reset').send({ email }), 202);
    const resetToken = await latestToken(userId, 'PASSWORD_RESET');
    const keys = journalPuts();

    expectDone(
      await api()
        .post('/auth/password-reset/confirm')
        .send({ token: resetToken, newPassword: NEW_PASSWORD }),
      204,
    );

    expect(await events(keys)).toEqual(
      sorted([
        { type: 'PASSWORD_RESET', userId },
        ...sessionIds.map((sessionId) => ({ type: 'SESSION_REVOKED', userId, sessionId })),
      ]),
    );
    const texts = (await entries(keys)).map(({ text }) => text).join('\n');
    for (const secret of [NEW_PASSWORD, resetToken, token, other]) {
      expect(texts).not.toContain(secret);
    }
  });

  it('a Google link writes GOOGLE_LINKED only: the rotation of its session is no event', async () => {
    const { userId, token } = await verifiedAccount();
    const started = await api().post('/me/google-link/start').set('Cookie', cookie(token));
    const nonce = recordSecret(startEnvelope.parse(started.body).data.nonce);
    const idToken = await googleIdToken({ email: gmailAddress(), nonce });
    const keys = journalPuts();

    const response = await api()
      .post('/me/google-link')
      .set('Cookie', cookie(token))
      .send({ idToken });

    expect(expectUser(response, 200)).toMatchObject({ id: userId, googleLinked: true });
    expect(await events(keys)).toEqual([{ type: 'GOOGLE_LINKED', userId }]);
    const texts = (await entries(keys)).map(({ text }) => text).join('\n');
    for (const secret of [idToken, nonce, token, sessionTokenOf(response)]) {
      expect(texts).not.toContain(secret);
    }
  });

  it('a sign-out writes SESSION_REVOKED for its session', async () => {
    const { userId, token } = await verifiedAccount();
    const sessionId = await sessionIdOf(token);
    const keys = journalPuts();

    expect((await api().post('/auth/logout').set('Cookie', cookie(token))).status).toBe(204);

    expect(await events(keys)).toEqual([{ type: 'SESSION_REVOKED', userId, sessionId }]);
  });

  it('a sign-out of a session revoked since the guard admitted it writes nothing', async () => {
    const { userId, token } = await verifiedAccount();
    const sessionId = await sessionIdOf(token);
    await testDb().prisma.$executeRaw`
      UPDATE sessions SET revoked_at = now() WHERE id = ${sessionId}::uuid`;
    const keys = journalPuts();

    await appGet(AccountsService).logout({ sessionId, userId, emailVerified: true });

    expect(keys).toEqual([]);
  });

  it('a Google sign-in that replaces the session of its cookie writes nothing', async () => {
    const { userId, token } = await googleOnlyUser();
    const idToken = await googleIdToken({ sub: `fake-google-subject-${userId}` });
    const keys = journalPuts();

    const response = await api()
      .post('/auth/google')
      .set('Cookie', cookie(token))
      .send({ idToken });

    expect(expectUser(response, 200)).toMatchObject({ id: userId });
    expect(await isRevoked(token)).toBe(true);
    expect(keys).toEqual([]);
  });

  it('a sign-in that replaces the session of its cookie writes nothing', async () => {
    const { email, token } = await verifiedAccount();
    const keys = journalPuts();

    const response = await signIn(email).set('Cookie', cookie(token));

    expectUser(response, 200);
    expect(keys).toEqual([]);
  });
});

describe('commands refused before their entry is registered', () => {
  it('a removal refused for the last owner of a workspace writes nothing', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    await workspaceEpisode(
      organization.id,
      owner.userId,
      member.userId,
      member.episodeId ?? '',
      'OWNER',
    );
    const keys = journalPuts();

    const response = await as(owner.token).post(
      `/organizations/${organization.id}/members/${member.episodeId ?? ''}/remove`,
    );

    expectError(response, 'LAST_OWNER', 409);
    expect(keys).toEqual([]);
  });

  it('a password change with a wrong current password writes nothing', async () => {
    const { token } = await verifiedAccount();
    const keys = journalPuts();

    const response = await api()
      .put('/me/password')
      .set('Cookie', cookie(token))
      .send({ currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(keys).toEqual([]);
  });

  it('a Google link whose nonce is no usable token, refused after its session was revoked, writes nothing', async () => {
    const { token } = await verifiedAccount();
    const idToken = await googleIdToken({ email: gmailAddress(), nonce: unknownToken() });
    const keys = journalPuts();

    const response = await api()
      .post('/me/google-link')
      .set('Cookie', cookie(token))
      .send({ idToken });

    expectError(response, 'TOKEN_INVALID', 400);
    expect(keys).toEqual([]);
  });
});

describe('grants', () => {
  it('joining a workspace and an organization by invitation writes nothing', async () => {
    const keys = journalPuts();

    await activeWorkspace();

    expect(keys).toEqual([]);
  });

  it('a promotion to OWNER by invitation writes nothing', async () => {
    const { owner, organization } = await ownedOrganization();
    const member = await actorIn(organization.id, 'member');
    const invitation = expectInvitation(
      await as(owner.token)
        .post(`/organizations/${organization.id}/invitations`)
        .send({ email: member.email, role: 'OWNER' }),
      201,
    );
    const keys = journalPuts();

    expectAcceptance(await accept(member.token, await tokenOfInvitation(invitation.id)));

    const { rows } = await fixtureClient().query<{ role: string }>(
      'SELECT role::text AS role FROM organization_memberships WHERE id = $1',
      [member.episodeId],
    );
    expect(rows).toEqual([{ role: 'OWNER' }]);
    expect(keys).toEqual([]);
  });

  it('a reactivation at either scope writes nothing', async () => {
    const { owner, organizationId, episodeId, workspaces } = await memberWithWorkspaces();
    const [{ workspaceId, membershipId }] = workspaces as [(typeof workspaces)[number]];
    const organizationPath = `/organizations/${organizationId}/members/${episodeId}`;
    const workspacePath = `/workspaces/${workspaceId}/members/${membershipId}`;
    expectMember(await as(owner.token).post(`${organizationPath}/deactivate`));
    expectWorkspaceMember(await as(owner.token).post(`${workspacePath}/deactivate`));
    const keys = journalPuts();

    expectMember(await as(owner.token).post(`${organizationPath}/reactivate`));
    expectWorkspaceMember(await as(owner.token).post(`${workspacePath}/reactivate`));

    expect(keys).toEqual([]);
  });
});

describe('a journal that cannot be written', () => {
  /** Makes every journal put fail as the provider would, and counts them. */
  function failingJournal(): string[] {
    const keys: string[] = [];
    const real = operations().put.bind(operations());
    jest.spyOn(operations(), 'put').mockImplementation((key, ...rest) => {
      if (!key.startsWith(PREFIX)) return real(key, ...rest);
      keys.push(key);
      return Promise.reject(new StorageUnavailable('FAILED'));
    });
    return keys;
  }

  it('leaves a removal answered as it would be, logs each type once and sends each put once', async () => {
    const { owner, organizationId, member, episodeId } = await memberWithWorkspaces();
    const keys = failingJournal();
    const from = logMark();

    const response = await as(owner.token).post(
      `/organizations/${organizationId}/members/${episodeId}/remove`,
    );

    expect(expectMember(response)).toMatchObject({
      id: episodeId,
      userId: member.userId,
      status: 'ENDED',
    });
    expect(keys).toHaveLength(3);
    const lines = logged('security_journal.write_failed', from);
    expect(lines.map((line) => line.type)).toEqual([
      'MEMBERSHIP_ENDED',
      'MEMBERSHIP_ENDED',
      'MEMBERSHIP_ENDED',
    ]);
    for (const line of lines) {
      expect(JSON.stringify(line)).not.toContain(member.userId);
      expect(JSON.stringify(line)).not.toContain(episodeId);
    }
    expect(logged('membership.remove', from)).toEqual([expect.objectContaining({ outcome: 'OK' })]);
  });

  it('leaves a sign-out answered as it would be', async () => {
    const { userId, token } = await verifiedAccount();
    const keys = failingJournal();
    const from = logMark();

    expect((await api().post('/auth/logout').set('Cookie', cookie(token))).status).toBe(204);

    expect(keys).toHaveLength(1);
    expect(logged('security_journal.write_failed', from)).toEqual([
      expect.objectContaining({ type: 'SESSION_REVOKED' }),
    ]);
    expect(JSON.stringify(logged('security_journal.write_failed', from))).not.toContain(userId);
  });
});

/**
 * One command of every call site that writes the journal from a transaction: the request, the
 * transaction's label, its success status, and whether its change is committed, as another
 * connection reads it.
 */
interface CallSite {
  readonly label: string;
  readonly status: number;
  readonly request: () => Promise<Response>;
  readonly committed: () => Promise<boolean>;
}

const statusOf = async (table: string, id: string): Promise<string> => {
  const [row] = await testDb().prisma.$queryRawUnsafe<{ status: string }[]>(
    `SELECT status::text AS status FROM ${table} WHERE id = $1::uuid`,
    id,
  );
  return row?.status ?? 'none';
};

const isRevokedId = async (sessionId: string): Promise<boolean> => {
  const [row] = await testDb().prisma.$queryRaw<{ revoked: boolean }[]>`
    SELECT revoked_at IS NOT NULL AS revoked FROM sessions WHERE id = ${sessionId}::uuid`;
  return row?.revoked ?? false;
};

async function organizationCommand(command: 'remove' | 'deactivate' | 'leave'): Promise<CallSite> {
  const { owner, organizationId, member, episodeId } = await memberWithWorkspaces();
  return {
    label: `membership.${command}`,
    status: command === 'leave' ? 204 : 200,
    request: () =>
      command === 'leave'
        ? as(member.token).post(`/organizations/${organizationId}/leave`)
        : as(owner.token).post(`/organizations/${organizationId}/members/${episodeId}/${command}`),
    committed: async () =>
      (await statusOf('organization_memberships', episodeId)) ===
      (command === 'deactivate' ? 'DEACTIVATED' : 'ENDED'),
  };
}

async function workspaceCommand(command: 'remove' | 'deactivate' | 'leave'): Promise<CallSite> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const membershipId = member.workspaceEpisodeId ?? '';
  return {
    label: `membership.${command}`,
    status: command === 'leave' ? 204 : 200,
    request: () =>
      command === 'leave'
        ? as(member.token).post(`/workspaces/${workspaceId}/leave`)
        : as(owner.token).post(`/workspaces/${workspaceId}/members/${membershipId}/${command}`),
    committed: async () =>
      (await statusOf('workspace_memberships', membershipId)) ===
      (command === 'deactivate' ? 'DEACTIVATED' : 'ENDED'),
  };
}

const CALL_SITES: readonly [string, () => Promise<CallSite>][] = [
  ['an organization removal', () => organizationCommand('remove')],
  ['an organization deactivation', () => organizationCommand('deactivate')],
  ['an organization departure', () => organizationCommand('leave')],
  ['a workspace removal', () => workspaceCommand('remove')],
  ['a workspace deactivation', () => workspaceCommand('deactivate')],
  ['a workspace departure', () => workspaceCommand('leave')],
  [
    'a reviewer revocation',
    async () => {
      const { organizationId, workspaceId, owner } = await ownedWorkspace();
      const member = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
      const path = `/workspaces/${workspaceId}/members/${member.workspaceEpisodeId ?? ''}`;
      expect((await as(owner.token).post(`${path}/grant-reviewer`)).status).toBe(200);
      return {
        label: 'workspace.reviewer_revoke',
        status: 200,
        request: () => as(owner.token).post(`${path}/revoke-reviewer`),
        committed: async () => {
          const [row] = await testDb().prisma.$queryRaw<{ eligible: boolean }[]>`
            SELECT reviewer_eligible AS eligible FROM workspace_memberships
             WHERE id = ${member.workspaceEpisodeId ?? ''}::uuid`;
          return row?.eligible === false;
        },
      };
    },
  ],
  [
    'a password change',
    async () => {
      const { userId, token } = await verifiedAccount();
      const other = await sessionIdOf(await extraSession(userId));
      return {
        label: 'auth.password.change',
        status: 204,
        request: () =>
          api()
            .put('/me/password')
            .set('Cookie', cookie(token))
            .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
        committed: () => isRevokedId(other),
      };
    },
  ],
  [
    'a password reset',
    async () => {
      const { userId, email, token } = await account();
      const sessionId = await sessionIdOf(token);
      expectDone(await api().post('/auth/password-reset').send({ email }), 202);
      const resetToken = await latestToken(userId, 'PASSWORD_RESET');
      return {
        label: 'auth.password-reset.confirm',
        status: 204,
        request: () =>
          api()
            .post('/auth/password-reset/confirm')
            .send({ token: resetToken, newPassword: NEW_PASSWORD }),
        committed: () => isRevokedId(sessionId),
      };
    },
  ],
  [
    'a Google link',
    async () => {
      const { userId, token } = await verifiedAccount();
      const started = await api().post('/me/google-link/start').set('Cookie', cookie(token));
      const nonce = recordSecret(startEnvelope.parse(started.body).data.nonce);
      const idToken = await googleIdToken({ email: gmailAddress(), nonce });
      return {
        label: 'auth.google.link',
        status: 200,
        request: () => api().post('/me/google-link').set('Cookie', cookie(token)).send({ idToken }),
        committed: async () => {
          const [row] = await testDb().prisma.$queryRaw<{ linked: boolean }[]>`
            SELECT count(*) > 0 AS linked FROM google_identities WHERE user_id = ${userId}::uuid`;
          return row?.linked ?? false;
        },
      };
    },
  ],
];

describe('every call site in a transaction', () => {
  it.each(CALL_SITES)(
    '%s writes its entries only once its change is committed',
    async (_name, prepare) => {
      const site = await prepare();
      const seen: boolean[] = [];
      const keys = journalPuts(async () => {
        seen.push(await site.committed());
      });

      expect((await site.request()).status).toBe(site.status);

      expect(keys.length).toBeGreaterThan(0);
      expect(seen).toEqual(keys.map(() => true));
      await entries(keys);
    },
  );

  it.each(CALL_SITES)('%s that fails just before COMMIT writes nothing', async (_name, prepare) => {
    const site = await prepare();
    const keys = journalPuts();
    useTransactionHooks({
      beforeCommit: (event) => {
        if (event.label === site.label) throw new Error('injected before COMMIT');
      },
    });

    expectError(await site.request(), 'INTERNAL_ERROR', 500);

    expect(await site.committed()).toBe(false);
    expect(keys).toEqual([]);
  });
});

// The writer's time limit (a security setting), written out here and not imported, and how much
// later than it a command may answer on a loaded machine.
const LIMIT_MS = 2_000;
const OVERRUN_MS = 1_000;

/**
 * Makes every journal put of the application's S3 client hang until the storage adapter aborts it
 * at its limit, as a provider that never answers; returns the number of journal puts sent.
 */
function silentJournal(): { readonly sent: () => number } {
  const client = appGet(S3Client);
  const real = client.send.bind(client) as (
    command: unknown,
    options?: unknown,
  ) => Promise<unknown>;
  let sent = 0;
  jest.spyOn(client, 'send').mockImplementation(((
    command: unknown,
    options?: { abortSignal?: AbortSignal },
  ) => {
    if (!(command instanceof PutObjectCommand) || command.input.Key?.startsWith(PREFIX) !== true) {
      return real(command, options);
    }
    sent += 1;
    return new Promise((_resolve, reject) => {
      options?.abortSignal?.addEventListener('abort', () => {
        reject(new Error('aborted by the storage adapter'));
      });
    });
  }) as never);
  return { sent: () => sent };
}

const COMMAND_SITES: readonly [string, () => Promise<Pick<CallSite, 'status' | 'request'>>][] = [
  ...CALL_SITES,
  [
    'a sign-out',
    async () => {
      const { token } = await verifiedAccount();
      return {
        status: 204,
        request: () => api().post('/auth/logout').set('Cookie', cookie(token)),
      };
    },
  ],
];

describe('every call site against a journal that never answers', () => {
  it.each(COMMAND_SITES)(
    '%s answers after one limit for all its entries, with every failure logged by then',
    async (_name, prepare) => {
      const site = await prepare();
      const journal = silentJournal();
      const from = logMark();
      const started = Date.now();

      const response = await site.request();

      const elapsed = Date.now() - started;
      expect(response.status).toBe(site.status);
      expect(journal.sent()).toBeGreaterThan(0);
      // The command waited for its journal (at least one limit) and for all of it at once.
      expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 50);
      expect(elapsed).toBeLessThan(LIMIT_MS + OVERRUN_MS);
      expect(logged('security_journal.write_failed', from)).toHaveLength(journal.sent());
    },
  );
});
