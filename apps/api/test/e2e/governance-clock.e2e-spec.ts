// The time of every governance write through HTTP on real PostgreSQL: each write path is sent
// while a raw transaction holds the organization row FOR UPDATE, is proven to wait on it, and
// every timestamp it writes must be later than the holder's clock_timestamp() read just before
// COMMIT. now() is the transaction start, earlier than the wait, so a path stamped with it fails.
//
//   const { response, heldUntil } = await whileOrganizationHeld(organizationId, () => request);
//   await expectStampedAfter(heldUntil, [['closed_at', Prisma.sql`SELECT closed_at FROM ...`]]);
import type { Client } from 'pg';
import type { Response } from 'supertest';
import { waitUntilBlocked } from '../support/barrier';
import { Prisma } from '../../src/generated/prisma/client';
import {
  as,
  expectOrganization,
  lockWaiterPid,
  openClient,
  ownedOrganization,
  setupGovernanceApp,
  testDb,
  uniqueName,
} from '../support/governance-app';

jest.setTimeout(30_000);

setupGovernanceApp();

interface Held {
  readonly response: Response;
  /** The holder's clock_timestamp() just before its COMMIT, as text (microseconds kept). */
  readonly heldUntil: string;
}

/**
 * Holds the organization row FOR UPDATE in a raw transaction, sends `request`, proves with
 * waitUntilBlocked that it waits behind the holder, runs `change` in the holder, reads the
 * holder's clock and commits.
 */
async function whileOrganizationHeld(
  organizationId: string,
  request: () => PromiseLike<Response>,
  change?: (holder: Client) => Promise<unknown>,
): Promise<Held> {
  const holder = await openClient();
  try {
    await holder.query('BEGIN');
    const { rows: self } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await holder.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
    const pending = Promise.resolve(request());
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.blockingPids).toEqual([self[0]?.pid]);
    await change?.(holder);
    const { rows: clock } = await holder.query<{ at: string }>(
      'SELECT clock_timestamp()::text AS at',
    );
    await holder.query('COMMIT');
    return { response: await pending, heldUntil: clock[0]?.at ?? '' };
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

/** A named scalar query that reads one timestamp the path wrote. */
type Stamp = readonly [name: string, query: Prisma.Sql];

/** Every stamp is present and later than `heldUntil`; a missing one counts as earlier. */
async function expectStampedAfter(heldUntil: string, stamps: readonly Stamp[]): Promise<void> {
  const values = Prisma.join(
    stamps.map(([name, query]) => Prisma.sql`(${name}::text, (${query}))`),
  );
  const rows = await testDb().prisma.$queryRaw<{ name: string; after: boolean | null }[]>`
    SELECT name, at > ${heldUntil}::timestamptz AS after
      FROM (VALUES ${values}) AS s(name, at)`;
  expect(Object.fromEntries(rows.map((row) => [row.name, row.after === true]))).toEqual(
    Object.fromEntries(stamps.map(([name]) => [name, true])),
  );
}

describe('organization metadata', () => {
  it('stamps an update after the organization lock it waited for', async () => {
    const { owner, organization } = await ownedOrganization();
    const { response, heldUntil } = await whileOrganizationHeld(organization.id, () =>
      as(owner.token).patch(`/organizations/${organization.id}`).send({ name: uniqueName() }),
    );
    expectOrganization(response, 200);
    await expectStampedAfter(heldUntil, [
      [
        'organizations.updated_at',
        Prisma.sql`SELECT updated_at FROM organizations WHERE id = ${organization.id}::uuid`,
      ],
    ]);
  });
});
