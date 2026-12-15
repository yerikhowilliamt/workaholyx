// The closure of a case against a registration in flight (System Design §4.4, §4.8.3; V-05, V-06),
// on real PostgreSQL: the decision and an objection share the card's gate, so whichever commits
// first is seen by the other. A barrier holds one transaction before COMMIT, and the wait of the
// other is read from PostgreSQL (pg_locks and pg_stat_activity), never assumed from a sleep.
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { waitUntilBlocked } from '../support/barrier';
import {
  claimCase,
  conflictCase,
  expectOk,
  post,
  readyToResolve,
  resolveCase,
} from '../support/case-scene';
import { deletionScene, type DeletionScene } from '../support/deletion-scene';
import {
  expectError,
  expectRecorded,
  lockWaiterPid,
  recordSecret,
  setupGovernanceApp,
  testDb,
  useBarrier,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

let s: DeletionScene;
beforeAll(async () => {
  s = await deletionScene();
});

interface CaseState {
  readonly status: string;
  readonly revision: number;
  readonly objections: number;
  readonly decisions: number;
}

async function stateOf(caseId: string): Promise<CaseState> {
  const [row] = await testDb().prisma.$queryRaw<CaseState[]>`
    SELECT d.status::text AS status, d.case_revision::integer AS revision,
           (SELECT count(*) FROM dispute_objections WHERE case_id = d.id)::integer AS objections,
           (SELECT count(*) FROM dispute_decisions WHERE case_id = d.id)::integer AS decisions
      FROM dispute_cases d WHERE d.id = ${caseId}::uuid`;
  if (row === undefined) throw new Error('No such case.');
  return row;
}

/** The reviewer's manual dispute of the change, sent now: its transaction is the one held. */
const dispute = (cardId: string, targetChangeId: string) =>
  post(s.reviewer, `/cards/${cardId}/disputes`, {
    operationId: uuidv7(),
    targetChangeId,
    reason: recordSecret(`Reason ${uuidv7()}`),
    expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
  });

describe('a decision against an objection in flight (V-05, V-06)', () => {
  it('waits for the registration, then refuses the preview it no longer matches and leaves the case open with the new objection', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);
    const before = await stateOf(scene.caseId);

    const barrier = useBarrier();
    const held = barrier.checkpoint('registration before COMMIT', 'beforeCommit', {
      label: 'card.dispute',
    });
    const registration = dispute(scene.cardId, scene.targetChangeId);
    await held.reached;
    const closing = resolveCase(s.owner, scene.caseId, body);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    // Nothing of either is committed while the registration holds the gate.
    expect(await stateOf(scene.caseId)).toEqual(before);
    held.release();

    expectRecorded(await registration);
    expectError(await closing, 'PREVIEW_STALE', 409);
    const after = await stateOf(scene.caseId);
    expect(after).toMatchObject({
      status: 'OPEN',
      objections: before.objections + 1,
      decisions: 0,
    });
    expect(after.revision).toBeGreaterThan(before.revision);

    // The handler previews again, with the new objection among them, and closes the case.
    const fresh = await readyToResolve(s.owner, scene.caseId);
    expectOk(await resolveCase(s.owner, scene.caseId, fresh.body));
    expect(await stateOf(scene.caseId)).toMatchObject({
      status: 'CLOSED',
      objections: 2,
      decisions: 1,
    });
  });

  it('closes first: an objection that waited for the gate finds the matter settled and answers STALE_FINAL', async () => {
    const scene = await conflictCase(s);
    await claimCase(s.owner, scene.caseId);
    const { body } = await readyToResolve(s.owner, scene.caseId);

    const barrier = useBarrier();
    const held = barrier.checkpoint('decision before COMMIT', 'beforeCommit', {
      label: 'case.resolve',
    });
    const closing = resolveCase(s.owner, scene.caseId, body);
    await held.reached;
    const registration = dispute(scene.cardId, scene.targetChangeId);
    const wait = await waitUntilBlocked(testDb().prisma, await lockWaiterPid());
    expect(wait.waitEventType).toBe('Lock');
    expect(await stateOf(scene.caseId)).toMatchObject({ status: 'OPEN', decisions: 0 });
    held.release();

    expectOk(await closing);
    expectError(await registration, 'STALE_FINAL', 409);
    // The late objection is not in the closed case and did not reopen it.
    expect(await stateOf(scene.caseId)).toMatchObject({
      status: 'CLOSED',
      objections: 1,
      decisions: 1,
    });
  });
});
