// Organizations for the browser tests, written straight into the test database: other people's,
// many at once, and changes made by somebody else.
import { databaseUrl, runPrefix } from '../../../api/test/integration/global-setup';
import {
  insertOrganization,
  insertOrganizationMembership,
  type Role,
} from '../../../api/test/support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../../api/test/support/schema';
import type { Account } from './accounts';

async function inDatabase<T>(work: (client: SchemaSession['client']) => Promise<T>): Promise<T> {
  const database = await openSchemaSession({ url: databaseUrl(`${runPrefix()}_web`) });
  try {
    return await work(database.client);
  } finally {
    await database.close();
  }
}

async function userId(client: SchemaSession['client'], { email }: Account): Promise<string> {
  const { rows } = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
    email,
  ]);
  if (rows[0] === undefined) throw new Error('The account is not in the test database.');
  return rows[0].id;
}

/** An organization with `member` in it, and its ID. Unless they own it, somebody else does. */
export async function insertedOrganization({
  member,
  role = 'OWNER',
  ...organization
}: {
  member: Account;
  role?: Role;
  name: string;
  description?: string;
}): Promise<string> {
  return inDatabase(async (client) => {
    const id = await insertOrganization(client, organization);
    if (role !== 'OWNER') {
      await insertOrganizationMembership(client, { organizationId: id, role: 'OWNER' });
    }
    await insertOrganizationMembership(client, {
      organizationId: id,
      userId: await userId(client, member),
      role,
    });
    return id;
  });
}

/** Organizations of `member`, joined one second apart in the order of `names`, and their IDs. */
export async function insertOrganizations(member: Account, names: string[]): Promise<string[]> {
  return inDatabase(async (client) => {
    const ids: string[] = [];
    const owner = await userId(client, member);
    const start = Date.now() - names.length * 1000;
    for (const [index, name] of names.entries()) {
      const id = await insertOrganization(client, { createdByUserId: owner, name });
      ids.push(id);
      await insertOrganizationMembership(client, {
        organizationId: id,
        userId: owner,
        role: 'OWNER',
        joinedAt: new Date(start + index * 1000),
      });
    }
    return ids;
  });
}

export type Access = 'ACTIVE' | 'DEACTIVATED' | 'ENDED';

/** What another owner does to a member. */
export async function setAccess(
  organizationId: string,
  member: Account,
  access: Access,
): Promise<void> {
  await inDatabase(async (client) => {
    await client.query(
      `UPDATE organization_memberships
          SET status = $3::membership_status,
              deactivated_at = CASE WHEN $3 = 'DEACTIVATED' THEN now() END,
              end_reason = CASE WHEN $3 = 'ENDED' THEN 'REMOVED'::membership_end_reason END,
              ended_at = CASE WHEN $3 = 'ENDED' THEN now() END
        WHERE organization_id = $1 AND user_id = $2`,
      [organizationId, await userId(client, member), access],
    );
  });
}

/** What another owner writes into the settings. */
export async function setDescription(organizationId: string, description: string): Promise<void> {
  await inDatabase(async (client) => {
    await client.query('UPDATE organizations SET description = $2 WHERE id = $1', [
      organizationId,
      description,
    ]);
  });
}

export async function setName(organizationId: string, name: string): Promise<void> {
  await inDatabase(async (client) => {
    await client.query('UPDATE organizations SET name = $2 WHERE id = $1', [organizationId, name]);
  });
}
