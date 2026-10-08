// Row fixtures for schema tests. Each inserts with raw SQL (no ORM), generates its UUIDv7 primary
// key with the application's generator (ERD §1.1) and returns the ID. They take any `pg` client, so
// a test can pass `schema.client` or a client that is inside a transaction. A fixture fills only
// what the schema needs; anything else a test cares about is an override or its own SQL.
import type { Client } from 'pg';
import { uuidv7 } from '../../src/common/ids/uuidv7';

type Queryable = Pick<Client, 'query'>;

export interface UserOverrides {
  email?: string;
  name?: string;
}

/** Inserts a `users` row and returns its ID. The default email is unique per ID. */
export async function insertUser(
  client: Queryable,
  overrides: UserOverrides = {},
): Promise<string> {
  const id = uuidv7();
  await client.query('INSERT INTO users (id, email, name, updated_at) VALUES ($1, $2, $3, now())', [
    id,
    overrides.email ?? `user-${id}@example.test`,
    overrides.name ?? 'Test User',
  ]);
  return id;
}

export interface OrganizationOverrides {
  /** The creating user. When absent, a user is inserted with `insertUser`. */
  createdByUserId?: string;
  name?: string;
  description?: string | null;
}

/** Inserts an `organizations` row and returns its ID. */
export async function insertOrganization(
  client: Queryable,
  overrides: OrganizationOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  await client.query(
    `INSERT INTO organizations (id, name, description, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, now())`,
    [id, overrides.name ?? 'Test Organization', overrides.description ?? null, createdByUserId],
  );
  return id;
}

export interface WorkspaceOverrides {
  /** The parent organization. When absent, one is inserted with `insertOrganization`. */
  organizationId?: string;
  /** The creating user. When absent, a user is inserted with `insertUser`. */
  createdByUserId?: string;
  name?: string;
  description?: string | null;
  status?: 'PENDING_ACTIVATION' | 'ACTIVE';
  /** Must be set exactly when `status` is `ACTIVE`; the fixture does not fill it in. */
  activatedAt?: Date | null;
  reviewRequired?: boolean;
  firstCardCreatedAt?: Date | null;
  timezone?: string;
}

/**
 * Inserts a `workspaces` row and returns its ID. The defaults (`PENDING_ACTIVATION`, review
 * required, `UTC`) are values for tests; the schema itself has no defaults for them.
 */
export async function insertWorkspace(
  client: Queryable,
  overrides: WorkspaceOverrides = {},
): Promise<string> {
  const id = uuidv7();
  const createdByUserId = overrides.createdByUserId ?? (await insertUser(client));
  const organizationId =
    overrides.organizationId ?? (await insertOrganization(client, { createdByUserId }));
  await client.query(
    `INSERT INTO workspaces (id, organization_id, name, description, status, activated_at,
       review_required, first_card_created_at, timezone, created_by_user_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
    [
      id,
      organizationId,
      overrides.name ?? 'Test Workspace',
      overrides.description ?? null,
      overrides.status ?? 'PENDING_ACTIVATION',
      overrides.activatedAt ?? null,
      overrides.reviewRequired ?? true,
      overrides.firstCardCreatedAt ?? null,
      overrides.timezone ?? 'UTC',
      createdByUserId,
    ],
  );
  return id;
}
