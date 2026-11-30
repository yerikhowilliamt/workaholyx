// The organization access policy on real PostgreSQL: the answer of each function for every state
// a caller's episode can be in, through the plain client and inside a transaction, and that an
// episode of another organization never counts.
import { connectTestDatabase, type TestDatabase } from '../../../test/integration/database';
import {
  insertOrganization,
  insertOrganizationMembership,
  insertUser,
} from '../../../test/support/fixtures';
import { openSchemaSession, type SchemaSession } from '../../../test/support/schema';
import { runInTransaction } from '../../common/database/transaction';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import {
  currentOrganizationEpisode,
  isActiveOrganizationOwner,
  type PolicyDb,
  requireOrganizationMember,
  requireOrganizationOwner,
} from './access';

jest.setTimeout(30_000);

let db: TestDatabase;
let schema: SchemaSession;

beforeAll(async () => {
  db = await connectTestDatabase();
  schema = await openSchemaSession(db);
});

afterAll(async () => {
  await schema.close();
  await db.disconnect();
});

beforeEach(async () => {
  await db.reset();
});

type State = 'none' | 'ended' | 'deactivated' | 'member' | 'owner';

const ENDED_AT = new Date('2026-11-01T00:00:00.000Z');

/** A user in `state` in a new organization who is also an active OWNER of a second one. */
async function caller(
  state: State,
): Promise<{ organizationId: string; userId: string; episodeId?: string }> {
  const organizationId = await insertOrganization(schema.client);
  const userId = await insertUser(schema.client);
  // An episode of another organization that, if it counted, would grant everything.
  await insertOrganizationMembership(schema.client, { userId, role: 'OWNER' });
  if (state === 'none') return { organizationId, userId };
  const episodeId = await insertOrganizationMembership(schema.client, {
    organizationId,
    userId,
    role: state === 'member' ? 'MEMBER' : 'OWNER',
    status: state === 'ended' ? 'ENDED' : state === 'deactivated' ? 'DEACTIVATED' : 'ACTIVE',
    endReason: state === 'ended' ? 'REMOVED' : null,
    endedAt: state === 'ended' ? ENDED_AT : null,
    deactivatedAt: state === 'deactivated' ? ENDED_AT : null,
  });
  return { organizationId, userId, episodeId };
}

/** The code of the ApiException `call` throws, or 'allowed' when it resolves. */
async function answer(call: Promise<unknown>): Promise<string> {
  try {
    await call;
    return 'allowed';
  } catch (error: unknown) {
    if (error instanceof ApiException) return error.code;
    throw error;
  }
}

// Reading an organization needs an active member; updating it and listing its members need an
// active owner. No current episode answers 404, a DEACTIVATED one 403.
const EXPECTED: Record<State, { member: string; owner: string; isOwner: boolean }> = {
  none: { member: 'NOT_FOUND', owner: 'NOT_FOUND', isOwner: false },
  ended: { member: 'NOT_FOUND', owner: 'NOT_FOUND', isOwner: false },
  deactivated: { member: 'FORBIDDEN', owner: 'FORBIDDEN', isOwner: false },
  member: { member: 'allowed', owner: 'FORBIDDEN', isOwner: false },
  owner: { member: 'allowed', owner: 'allowed', isOwner: true },
};

describe.each(['plain client', 'transaction'] as const)('through the %s', (via) => {
  const using = <T>(work: (client: PolicyDb) => Promise<T>): Promise<T> =>
    via === 'plain client'
      ? work(db.prisma)
      : runInTransaction(db.prisma, ({ tx }) => work(tx), { label: 'access.test' });

  it.each(Object.keys(EXPECTED) as State[])(
    'answers for a caller whose episode is %s',
    async (state) => {
      const { organizationId, userId, episodeId } = await caller(state);
      const expected = EXPECTED[state];

      expect(await answer(using((c) => requireOrganizationMember(c, organizationId, userId)))).toBe(
        expected.member,
      );
      expect(await answer(using((c) => requireOrganizationOwner(c, organizationId, userId)))).toBe(
        expected.owner,
      );
      expect(await using((c) => isActiveOrganizationOwner(c, organizationId, userId))).toBe(
        expected.isOwner,
      );

      const episode = await using((c) => currentOrganizationEpisode(c, organizationId, userId));
      if (state === 'none' || state === 'ended') {
        expect(episode).toBeNull();
      } else {
        expect(episode).toMatchObject({
          id: episodeId,
          role: state === 'member' ? 'MEMBER' : 'OWNER',
          status: state === 'deactivated' ? 'DEACTIVATED' : 'ACTIVE',
          deactivatedAt: state === 'deactivated' ? ENDED_AT : null,
        });
      }
    },
  );
});

it('returns the ACTIVE episode it allowed', async () => {
  const { organizationId, userId, episodeId } = await caller('owner');
  await expect(requireOrganizationOwner(db.prisma, organizationId, userId)).resolves.toMatchObject({
    id: episodeId,
    role: 'OWNER',
    status: 'ACTIVE',
  });
});

it('counts the current episode, not an ended earlier one of the same user', async () => {
  const { organizationId, userId } = await caller('member');
  await insertOrganizationMembership(schema.client, {
    organizationId,
    userId,
    role: 'OWNER',
    status: 'ENDED',
    endReason: 'LEFT',
    endedAt: ENDED_AT,
  });
  expect(await answer(requireOrganizationOwner(db.prisma, organizationId, userId))).toBe(
    'FORBIDDEN',
  );
  expect(await isActiveOrganizationOwner(db.prisma, organizationId, userId)).toBe(false);
});

it('answers 404 for an organization that does not exist', async () => {
  const userId = await insertUser(schema.client);
  await insertOrganizationMembership(schema.client, { userId, role: 'OWNER' });
  expect(await answer(requireOrganizationMember(db.prisma, uuidv7(), userId))).toBe('NOT_FOUND');
});

it("never counts another user's episode in the organization", async () => {
  const { organizationId } = await caller('owner');
  const stranger = await insertUser(schema.client);
  expect(await answer(requireOrganizationMember(db.prisma, organizationId, stranger))).toBe(
    'NOT_FOUND',
  );
});
