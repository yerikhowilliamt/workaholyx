// Unit tests of the governance lock-chain declarations (System Design §4.8.3)
// and of the helpers that run them: each helper asks lockRows for exactly its
// declared steps. The order rules themselves, and every interleaving, are
// proven on real PostgreSQL in lock-chains.int-spec.ts.
import { describe, expect, it } from '@jest/globals';

import {
  LEVEL_TABLES,
  LOCK_LEVELS,
  type LockLevel,
  type LockMode,
  type Transaction,
} from '../database/transaction.js';
import {
  acquireLockChain,
  GOVERNANCE_LOCK_CHAINS,
  INVITATION_CHAIN,
  LockChainUsageError,
  lockInvitationScope,
  lockMembershipCascade,
  lockProtectedWrite,
  lockWorkspaceSettings,
  MEMBERSHIP_CASCADE_CHAIN,
  PROTECTED_WRITE_GUARD,
  WORKSPACE_SETTINGS_CHAIN,
} from './lock-chains.js';

interface Call {
  level: LockLevel;
  table: string;
  ids: string[];
  mode: LockMode;
}

const ORG = '01900000-0000-7000-8000-000000000001';
const OTHER_ORG = '01900000-0000-7000-8000-000000000002';
const WS_A = '01900000-0000-7000-8000-00000000000a';
const WS_B = '01900000-0000-7000-8000-00000000000b';
const WS_FOREIGN = '01900000-0000-7000-8000-00000000000f';

/** A Transaction that records lock requests; rows exist per `workspaceOrganization`. */
function recordingTransaction(): { tx: Transaction; calls: Call[] } {
  const calls: Call[] = [];
  const workspaceOrganization = new Map([
    [WS_A, ORG],
    [WS_B, ORG],
    [WS_FOREIGN, OTHER_ORG],
  ]);
  const exists = (id: string) => id === ORG || id === OTHER_ORG || workspaceOrganization.has(id);
  const tx = {
    attempt: 1,
    afterCommit: () => undefined,
    lockRows: (level: LockLevel, table: string, ids: readonly string[], mode: LockMode) => {
      calls.push({ level, table, ids: [...ids], mode });
      return Promise.resolve([...ids].filter(exists).sort());
    },
    db: {
      workspace: {
        findMany: (args: { where: { id: { in: string[] }; organizationId: string } }) =>
          Promise.resolve(
            args.where.id.in
              .filter((id) => workspaceOrganization.get(id) === args.where.organizationId)
              .sort()
              .map((id) => ({ id })),
          ),
      },
    },
  } as unknown as Transaction;
  return { tx, calls };
}

describe('governance lock-chain declarations', () => {
  it('lists every B1 chain once, with its §4.8.3 rows', () => {
    expect(GOVERNANCE_LOCK_CHAINS.map((chain) => chain.name)).toEqual([
      'protected-write-guard',
      'membership-cascade',
      'invitation',
      'workspace-settings',
    ]);
    expect(MEMBERSHIP_CASCADE_CHAIN.matrixRows).toEqual([
      'Membership removal, deactivation, departure, reactivation, organization cascade',
    ]);
    expect(INVITATION_CHAIN.matrixRows).toEqual(['Invitation create, cancel, resend, accept']);
    expect(WORKSPACE_SETTINGS_CHAIN.matrixRows).toEqual([
      'Reviewer eligibility change',
      'Review policy, timezone, labels, workspace metadata',
    ]);
  });

  it.each(GOVERNANCE_LOCK_CHAINS.map((chain) => [chain.name, chain] as const))(
    '%s goes strictly top-down from the organization, each level on its own table',
    (_name, chain) => {
      const levels = chain.steps.map((step) => LOCK_LEVELS.indexOf(step.level));
      expect(levels[0]).toBe(0);
      for (let index = 1; index < levels.length; index += 1) {
        expect(levels[index]).toBeGreaterThan(levels[index - 1] ?? Infinity);
      }
      for (const step of chain.steps) {
        expect(step.table).toBe(LEVEL_TABLES[step.level as keyof typeof LEVEL_TABLES]);
      }
    },
  );

  it('takes the organization exclusively for governance and shared for the rest', () => {
    const organizationMode = (steps: typeof PROTECTED_WRITE_GUARD.steps) => steps[0]?.mode;
    expect(organizationMode(PROTECTED_WRITE_GUARD.steps)).toBe('share');
    expect(organizationMode(MEMBERSHIP_CASCADE_CHAIN.steps)).toBe('update');
    expect(organizationMode(INVITATION_CHAIN.steps)).toBe('update');
    expect(organizationMode(WORKSPACE_SETTINGS_CHAIN.steps)).toBe('share');
    expect(PROTECTED_WRITE_GUARD.steps).toHaveLength(1);
    for (const chain of [MEMBERSHIP_CASCADE_CHAIN, INVITATION_CHAIN, WORKSPACE_SETTINGS_CHAIN]) {
      expect(chain.steps[1]?.mode).toBe('update');
    }
  });
});

describe('governance lock helpers', () => {
  it('lockProtectedWrite takes only the organization FOR SHARE', async () => {
    const { tx, calls } = recordingTransaction();
    expect(await lockProtectedWrite(tx, ORG)).toBe(true);
    expect(calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [ORG], mode: 'share' },
    ]);
  });

  it('lockMembershipCascade takes the organization, then every affected workspace, FOR UPDATE', async () => {
    const { tx, calls } = recordingTransaction();
    const scope = await lockMembershipCascade(tx, ORG, [WS_B, WS_A]);
    // One request for the whole set: lockRows sorts it and locks in ID order.
    expect(calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [ORG], mode: 'update' },
      { level: 'workspace', table: 'workspaces', ids: [WS_B, WS_A], mode: 'update' },
    ]);
    expect(scope).toEqual({ organizationFound: true, workspaceIds: [WS_A, WS_B] });
  });

  it('lockMembershipCascade with no affected workspace takes only the organization', async () => {
    const { tx, calls } = recordingTransaction();
    expect(await lockMembershipCascade(tx, ORG, [])).toEqual({
      organizationFound: true,
      workspaceIds: [],
    });
    expect(calls).toHaveLength(1);
  });

  it('lockInvitationScope adds the workspace only when the invitation is workspace-scoped', async () => {
    const organizationScoped = recordingTransaction();
    await lockInvitationScope(organizationScoped.tx, ORG, null);
    expect(organizationScoped.calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [ORG], mode: 'update' },
    ]);

    const workspaceScoped = recordingTransaction();
    expect(await lockInvitationScope(workspaceScoped.tx, ORG, WS_A)).toEqual({
      organizationFound: true,
      workspaceIds: [WS_A],
    });
    expect(workspaceScoped.calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [ORG], mode: 'update' },
      { level: 'workspace', table: 'workspaces', ids: [WS_A], mode: 'update' },
    ]);
  });

  it('lockWorkspaceSettings takes the organization FOR SHARE and the workspace FOR UPDATE', async () => {
    const { tx, calls } = recordingTransaction();
    await lockWorkspaceSettings(tx, ORG, WS_A);
    expect(calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [ORG], mode: 'share' },
      { level: 'workspace', table: 'workspaces', ids: [WS_A], mode: 'update' },
    ]);
  });

  it('reports a missing organization and neither returns nor locks a workspace of another organization', async () => {
    const missingOrganization = recordingTransaction();
    const missing = '01900000-0000-7000-8000-0000000000ff';
    expect(await lockWorkspaceSettings(missingOrganization.tx, missing, WS_A)).toEqual({
      organizationFound: false,
      workspaceIds: [],
    });
    expect(missingOrganization.calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [missing], mode: 'share' },
    ]);

    const cascade = recordingTransaction();
    expect(await lockMembershipCascade(cascade.tx, ORG, [WS_FOREIGN, WS_A])).toEqual({
      organizationFound: true,
      workspaceIds: [WS_A],
    });
    expect(cascade.calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [ORG], mode: 'update' },
      { level: 'workspace', table: 'workspaces', ids: [WS_A], mode: 'update' },
    ]);

    const settings = recordingTransaction();
    expect(await lockWorkspaceSettings(settings.tx, ORG, WS_FOREIGN)).toEqual({
      organizationFound: true,
      workspaceIds: [],
    });
    expect(settings.calls).toEqual([
      { level: 'organization', table: 'organizations', ids: [ORG], mode: 'share' },
    ]);
  });

  it('rejects a non-UUID ID with the lockRows error before locking anything', async () => {
    const { tx, calls } = recordingTransaction();
    const misuses = [
      () => lockMembershipCascade(tx, ORG, [WS_A, 'not-a-uuid']),
      () => lockInvitationScope(tx, ORG, 'not-a-uuid'),
      () => lockWorkspaceSettings(tx, 'not-a-uuid', WS_A),
    ];
    for (const misuse of misuses) {
      await expect(misuse()).rejects.toThrow(new TypeError('lockRows accepts UUIDs only'));
    }
    expect(calls).toEqual([]);
  });

  it('rejects IDs that do not fit the declaration before locking anything', async () => {
    const { tx, calls } = recordingTransaction();
    await expect(acquireLockChain(tx, INVITATION_CHAIN, [[ORG]])).rejects.toThrow(
      LockChainUsageError,
    );
    await expect(acquireLockChain(tx, INVITATION_CHAIN, [[ORG], [WS_A, WS_B]])).rejects.toThrow(
      LockChainUsageError,
    );
    await expect(acquireLockChain(tx, PROTECTED_WRITE_GUARD, [[]])).rejects.toThrow(
      LockChainUsageError,
    );
    expect(calls).toEqual([]);
  });
});
