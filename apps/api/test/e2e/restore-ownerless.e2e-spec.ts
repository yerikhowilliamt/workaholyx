// The restore tool's exit 3 and the runbook's way out of it (System Design §5.4.4 step 2): an
// ownership handed over after the backup, of which the journal holds only the owner who left. The
// dump is restored with pg_restore into a second harness database and the built tool runs against
// it. The SQL that copies the successor's episode back from the pre-restore copy is not written
// here: it is read out of the runbook, so a change to the documented text is a change to this test.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { OperationsStorage } from '../../src/common/storage/storage.service';
import { databaseUrl } from '../integration/global-setup';
import { testDatabaseName, workerKey } from '../integration/database';
import { BUILD_AND_START_TIMEOUT_MS, buildApi } from '../support/api-process';
import {
  accept,
  activeWorkspace,
  appGet,
  as,
  expectAcceptance,
  expectInvitation,
  setupGovernanceApp,
  testDb,
  tokenOfInvitation,
  verifiedAccount,
  workspaceEpisodesOf,
} from '../support/governance-app';
import {
  databaseNow,
  dumpDatabase,
  restoreDatabase,
  runBuiltTool,
  runPsql,
  setupRestoreTool,
  toolGet,
} from '../support/restore';

jest.setTimeout(BUILD_AND_START_TIMEOUT_MS);

setupGovernanceApp();
setupRestoreTool();

const NONE = '00000000-0000-0000-0000-000000000000';
const restored = testDatabaseName(`ownerless_${workerKey()}`);
const RUNBOOK = join(__dirname, '../../../../docs/deployment.md');

beforeAll(() => buildApi(), BUILD_AND_START_TIMEOUT_MS);

/** The statements of the runbook's copy, as the operator's heredoc passes them to psql. */
function runbookCopy(): string {
  const lines = readFileSync(RUNBOOK, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.endsWith("<<'SQL'"));
  const end = lines.findIndex((line, index) => index > start && line.trim() === 'SQL');
  if (start === -1 || end === -1) throw new Error('The runbook holds no copy of the ownership.');
  const indent = (lines[start + 1] ?? '').length - (lines[start + 1] ?? '').trimStart().length;
  return lines
    .slice(start + 1, end)
    .map((line) => line.slice(indent))
    .join('\n');
}

async function inRestored<T>(sql: string, values: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: databaseUrl(restored) });
  await client.connect();
  try {
    return (await client.query(sql, values)).rows as T[];
  } finally {
    await client.end();
  }
}

/** The scene up to the dump: a workspace with an owner, and the account that will succeed them. */
async function scene(successorIsMember: boolean) {
  const w = await activeWorkspace();
  const successor = await verifiedAccount();
  const invite = async (role: 'MEMBER' | 'OWNER') =>
    expectAcceptance(
      await accept(
        successor.token,
        await tokenOfInvitation(
          expectInvitation(
            await as(w.owner.token)
              .post(`/workspaces/${w.workspace.id}/invitations`)
              .send({ email: successor.email, role }),
            201,
          ).id,
        ),
      ),
    );
  if (successorIsMember) await invite('MEMBER');
  const dump = await dumpDatabase(testDb().name);
  const snapshot = await databaseNow();
  return { w, successor, invite, dump, snapshot };
}

/**
 * After the backup, as ordinary commands: the successor becomes a Workspace Owner and the first
 * Workspace Owner leaves. The journal entry goes to the spec's bucket, as the drill does.
 */
async function handOver(
  w: Awaited<ReturnType<typeof scene>>['w'],
  becomeOwner: () => Promise<unknown>,
): Promise<void> {
  const application = appGet(OperationsStorage);
  const put = application.put.bind(application);
  jest
    .spyOn(application, 'put')
    .mockImplementation((key, ...rest) =>
      key.startsWith('security-journal/')
        ? toolGet(OperationsStorage).put(key, ...rest)
        : put(key, ...rest),
    );
  await becomeOwner();
  expect(
    (await as(w.workspaceOwner.token).post(`/workspaces/${w.workspace.id}/leave`)).status,
  ).toBe(204);
  jest.restoreAllMocks();
}

const tool = (snapshot: Date) =>
  runBuiltTool(['--snapshot-finished-at', snapshot.toISOString()], {
    DATABASE_URL: databaseUrl(restored),
  });

describe.each([
  ['joins as an owner', false],
  ['is a member that is promoted in place', true],
])('a successor who %s after the backup', (_name, promoted) => {
  it('stops the tool at exit 3, and the runbook copy lets the same command finish', async () => {
    const { w, successor, invite, dump, snapshot } = await scene(promoted);
    await handOver(w, () => invite('OWNER'));
    const [episode] = await workspaceEpisodesOf(successor.userId);
    expect(episode).toBeDefined();
    await restoreDatabase(restored, dump);

    const stopped = await tool(snapshot);
    expect(stopped.code).toBe(3);
    expect(stopped.events.at(-1)).toBe('restore.stopped');
    expect(stopped.text).toContain(w.workspace.id);
    const owners = `SELECT user_id AS "userId" FROM workspace_memberships
                     WHERE workspace_id = $1 AND role = 'OWNER' AND status = 'ACTIVE'`;
    // The restored copy never held the successor as an owner.
    expect(await inRestored(owners, [w.workspace.id])).not.toContainEqual({
      userId: successor.userId,
    });

    const copied = await runPsql(
      restored,
      { source: testDb().name, wm: String(episode?.id), om: NONE },
      runbookCopy(),
    );
    expect(copied).toContain('workspace_memberships');
    expect(await inRestored("SELECT 1 FROM pg_extension WHERE extname = 'dblink'")).toEqual([]);

    const finished = await tool(snapshot);
    expect(finished.code).toBe(0);
    expect(finished.events.at(-1)).toBe('restore.finished');
    expect(await inRestored(owners, [w.workspace.id])).toEqual([{ userId: successor.userId }]);
    expect(
      await inRestored('SELECT status::text AS status FROM workspace_memberships WHERE id = $1', [
        w.workspaceOwnerEpisodeId,
      ]),
    ).toEqual([{ status: 'ENDED' }]);
    // The history shows how the successor became an owner.
    expect(
      await inRestored(
        `SELECT event_type::text AS type FROM membership_events
          WHERE workspace_membership_id = $1 ORDER BY event_type::text`,
        [episode?.id],
      ),
    ).toContainEqual({ type: promoted ? 'PROMOTED_TO_OWNER' : 'JOINED' });
  });
});

it('applies nothing when the backup does not hold the successor`s account', async () => {
  const { w, dump } = await scene(false);
  const late = await verifiedAccount(); // created after the dump
  const application = await (async () => {
    const invitation = expectInvitation(
      await as(w.owner.token)
        .post(`/workspaces/${w.workspace.id}/invitations`)
        .send({ email: late.email, role: 'OWNER' }),
      201,
    );
    expectAcceptance(await accept(late.token, await tokenOfInvitation(invitation.id)));
    return (await workspaceEpisodesOf(late.userId))[0];
  })();
  await restoreDatabase(restored, dump);
  const counts = () =>
    inRestored<{ n: number }>(
      `SELECT (SELECT count(*) FROM invitations)::int + (SELECT count(*) FROM organization_memberships)::int
            + (SELECT count(*) FROM workspace_memberships)::int + (SELECT count(*) FROM membership_events)::int AS n`,
    );
  const before = await counts();

  await expect(
    runPsql(
      restored,
      { source: testDb().name, wm: String(application?.id), om: NONE },
      runbookCopy(),
    ),
  ).rejects.toThrow(/violates foreign key constraint/);

  expect(await counts()).toEqual(before);
  expect(await inRestored("SELECT 1 FROM pg_extension WHERE extname = 'dblink'")).toEqual([]);
});
