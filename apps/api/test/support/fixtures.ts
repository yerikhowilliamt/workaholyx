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
