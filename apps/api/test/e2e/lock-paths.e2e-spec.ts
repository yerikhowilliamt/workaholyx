// The lock order of every path (System Design §4.8.3, ADR-0002): each path of the path table is run
// once, with every lock request of the process captured, and must lock exactly as its row says,
// top down, under its own transaction label, and move the board revision only as its row says.
// Each runner prepares its path without the hooks, then `act` runs the path alone with them. The
// table is complete when every non-GET route of the application and every job type the worker
// handles is the route or the job of a row (ROUTES).
import { Readable } from 'node:stream';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import type { Response } from 'supertest';
import { AppModule } from '../../src/app.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { LockOrderTracker } from '../../src/common/database/lock-order';
import { type LockEvent, runInTransaction } from '../../src/common/database/transaction';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import {
  ApiLogger,
  createJsonLogger,
  WORKER_SERVICE,
} from '../../src/common/logging/logger.module';
import {
  type ClaimedJob,
  JOB_HANDLERS,
  JOB_RUNNER_DEFAULTS,
  JobRunner,
} from '../../src/modules/jobs/job-runner';
import { StorageService } from '../../src/common/storage/storage.service';
import { createCheckDeletionJournalHandler } from '../../src/modules/jobs/check-deletion-journal.handler';
import { createPurgeCardHandler } from '../../src/modules/jobs/purge-card.handler';
import { createCleanRetainedFileHandler } from '../../src/modules/jobs/clean-retained-file.handler';
import { createCleanUploadAttemptHandler } from '../../src/modules/jobs/clean-upload-attempt.handler';
import { createFinalizeChangeWindowHandler } from '../../src/modules/jobs/finalize-change-window.handler';
import { createSendEmailHandler } from '../../src/modules/jobs/send-email.handler';
import { createVerifyChangeAnchorHandler } from '../../src/modules/jobs/verify-change-anchor.handler';
import { RealtimePublisher } from '../../src/modules/realtime/realtime-publisher';
import { RealtimeRevocation } from '../../src/modules/realtime/revocation';
import { purgeJournaledCards } from '../../src/modules/restore/card-deletions';
import { replayRevocations } from '../../src/modules/restore/security-replay';
import { applySnapshotRule } from '../../src/modules/restore/snapshot-anchors';
import { WorkerModule } from '../../src/worker.module';
import { appGet } from '../support/accounts-app';
import { type CardPath, type PathKey, PATHS } from '../support/card-paths';
import {
  cardContextRef,
  commentContextRef,
  insertAttachment,
  insertBoard,
  insertCard,
  insertCardDeletionRecord,
  insertCardDeletionRequest,
  insertDisputeCase,
  insertFinishedCard,
  insertNotification,
  setChangeWindow,
} from '../support/fixtures';
import { claimPurgeJob, moveAuthorization } from '../support/deletion-scene';
import { fakeSubject } from '../support/google-id-tokens';
import {
  accept,
  account,
  api,
  as,
  cookie,
  expectInvitation,
  fakeEmail,
  fixtureClient,
  gmailAddress,
  googleIdToken,
  googleOnlyUser,
  latestToken,
  NEW_PASSWORD,
  ownedOrganization,
  ownedWorkspace,
  PASSWORD,
  recordSecret,
  setupGovernanceApp,
  signIn,
  testDb,
  tokenOfInvitation,
  uniqueBoardName,
  uniqueName,
  useTransactionHooks,
  verifiedAccount,
  workspaceActorIn,
  workspaceIn,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp({ google: true });

/**
 * A path made ready to run: `act` runs it alone; `boardId` is the board of its scope, which it
 * advances when its row says so and keeps as it was otherwise.
 */
interface Prepared {
  readonly act: () => Promise<unknown>;
  readonly boardId?: string;
  /** For a move: how many cards the column's card lock must name. */
  readonly columnCards?: number;
}

/** Sends a request and fails unless it answers `status`; returns the response. */
async function expectStatus(request: PromiseLike<Response>, status: number): Promise<Response> {
  const response = await request;
  expect({
    status: response.status,
    body: response.status === status ? null : (response.body as unknown),
  }).toEqual({ status, body: null });
  return response;
}

const dataOf = (response: Response): Record<string, unknown> =>
  (response.body as { data: Record<string, unknown> }).data;

// ---------------------------------------------------------------------------------------------
// Governance scenes.

/**
 * The boards the scenes of the running path made. Each holds cards of the scene's people, so a
 * governance path that moved the revision of a board where it changes someone's hold (System
 * Design §4.8.3: governance changes do not advance board revisions) fails on that board itself.
 */
const sceneBoards: string[] = [];

/** An organization with one workspace that holds a board with a card of the owner. */
async function organizationScene() {
  const { owner, organization } = await ownedOrganization();
  const workspaceId = await workspaceIn(organization.id, owner.userId);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
  });
  await insertCard(fixtureClient(), {
    boardId,
    createdByUserId: owner.userId,
    assigneeUserId: owner.userId,
  });
  sceneBoards.push(boardId);
  return { owner, organizationId: organization.id, workspaceId, boardId };
}

/**
 * An organization member who holds a current episode in one workspace, and is the assignee of
 * one card and the reviewer of another on the scene's board.
 */
async function memberScene() {
  const scene = await organizationScene();
  const member = await workspaceActorIn(
    scene.workspaceId,
    scene.organizationId,
    'workspace member',
  );
  const base = { boardId: scene.boardId, createdByUserId: scene.owner.userId };
  await insertCard(fixtureClient(), {
    ...base,
    assigneeUserId: member.userId,
    reviewerUserId: scene.owner.userId,
  });
  await insertCard(fixtureClient(), {
    ...base,
    assigneeUserId: scene.owner.userId,
    reviewerUserId: member.userId,
  });
  return { ...scene, member };
}

async function workspaceOwnerScene() {
  const scene = await memberScene();
  const workspaceOwner = await workspaceActorIn(
    scene.workspaceId,
    scene.organizationId,
    'workspace owner',
  );
  return { ...scene, workspaceOwner };
}

/** The member scene plus a second Workspace Owner who handles an open case of a card of the board. */
async function handlerScene() {
  const scene = await workspaceOwnerScene();
  const handler = await workspaceActorIn(
    scene.workspaceId,
    scene.organizationId,
    'workspace owner',
  );
  const { cardId } = await insertCard(fixtureClient(), {
    boardId: scene.boardId,
    createdByUserId: scene.owner.userId,
    assigneeUserId: scene.member.userId,
  });
  await insertDisputeCase(fixtureClient(), { cardId, handlerUserId: handler.userId });
  return { ...scene, handler };
}

const organizationMember = (organizationId: string, membershipId: string | null, command: string) =>
  `/organizations/${organizationId}/members/${String(membershipId)}/${command}`;
const workspaceMember = (workspaceId: string, membershipId: string | null, command: string) =>
  `/workspaces/${workspaceId}/members/${String(membershipId)}/${command}`;

function organizationMembership(command: 'remove' | 'deactivate' | 'reactivate') {
  return async (): Promise<Prepared> => {
    const { owner, organizationId, member } = await memberScene();
    if (command === 'reactivate') {
      await expectStatus(
        as(owner.token).post(organizationMember(organizationId, member.episodeId, 'deactivate')),
        200,
      );
    }
    return {
      act: () =>
        expectStatus(
          as(owner.token).post(organizationMember(organizationId, member.episodeId, command)),
          200,
        ),
    };
  };
}

function workspaceMembership(command: 'remove' | 'deactivate' | 'reactivate') {
  return async (): Promise<Prepared> => {
    const { workspaceId, member, workspaceOwner } = await workspaceOwnerScene();
    const path = (name: string) => workspaceMember(workspaceId, member.workspaceEpisodeId, name);
    if (command === 'reactivate') {
      await expectStatus(as(workspaceOwner.token).post(path('deactivate')), 200);
    }
    return { act: () => expectStatus(as(workspaceOwner.token).post(path(command)), 200) };
  };
}

type Scope = 'organization' | 'workspace';

/** The inviter and the invitation route of a scope. */
async function invitationScene(scope: Scope) {
  const scene = await workspaceOwnerScene();
  return scope === 'organization'
    ? { ...scene, inviter: scene.owner, base: `/organizations/${scene.organizationId}/invitations` }
    : {
        ...scene,
        inviter: scene.workspaceOwner,
        base: `/workspaces/${scene.workspaceId}/invitations`,
      };
}

function invitationCreate(scope: Scope, pending: boolean) {
  return async (): Promise<Prepared> => {
    const { inviter, base } = await invitationScene(scope);
    const body = { email: fakeEmail(), role: 'MEMBER' };
    if (pending) await expectStatus(as(inviter.token).post(base).send(body), 201);
    return {
      act: () => expectStatus(as(inviter.token).post(base).send(body), pending ? 200 : 201),
    };
  };
}

function invitationCommand(scope: Scope, command: 'cancel' | 'resend') {
  return async (): Promise<Prepared> => {
    const { inviter, base } = await invitationScene(scope);
    const invitation = expectInvitation(
      await as(inviter.token).post(base).send({ email: fakeEmail(), role: 'MEMBER' }),
      201,
    );
    return {
      act: () =>
        expectStatus(
          as(inviter.token).post(`${base}/${invitation.id}/${command}`),
          command === 'resend' ? 201 : 200,
        ),
    };
  };
}

function invitationAccept(scope: Scope) {
  return async (): Promise<Prepared> => {
    const { inviter, base } = await invitationScene(scope);
    const invitee = await verifiedAccount();
    const invitation = expectInvitation(
      await as(inviter.token).post(base).send({ email: invitee.email, role: 'MEMBER' }),
      201,
    );
    const token = await tokenOfInvitation(invitation.id);
    return { act: () => expectStatus(accept(invitee.token, token), 200) };
  };
}

// ---------------------------------------------------------------------------------------------
// Card scenes.

async function boardRevision(boardId: string): Promise<number> {
  const [row] = await testDb().prisma.$queryRaw<{ revision: bigint }[]>`
    SELECT board_revision AS revision FROM boards WHERE id = ${boardId}::uuid`;
  return Number(row?.revision ?? -1);
}

/** A board of an eligible Workspace Owner, a member to assign, and a way to create cards. */
async function cardScene(reviewRequired = true) {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [owner.workspaceEpisodeId],
  );
  await fixtureClient().query('UPDATE workspaces SET review_required = $2 WHERE id = $1', [
    workspaceId,
    reviewRequired,
  ]);
  const boardId = await insertBoard(fixtureClient(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  // The reviewer is not the owner who creates, edits and cancels: a path that notifies the
  // reviewer then has a recipient other than its actor, and its row is compared in full.
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await fixtureClient().query(
    'UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1',
    [reviewer.workspaceEpisodeId],
  );
  const createBody = () => ({
    operationId: uuidv7(),
    title: recordSecret(`Card ${uuidv7()}`),
    assigneeUserId: assignee.userId,
    ...(reviewRequired ? { reviewerUserId: reviewer.userId } : {}),
  });
  const create = async (): Promise<string> =>
    String(
      dataOf(
        await expectStatus(
          as(owner.token).post(`/boards/${boardId}/cards`).send(createBody()),
          200,
        ),
      ).cardId,
    );
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer, createBody, create };
}

type CardScene = Awaited<ReturnType<typeof cardScene>>;

/**
 * A started card and a way for an owner to cancel it from version 0, which conflicts with the
 * start: the assignee, who made the change, is the target actor, and a second owner is told.
 */
async function conflictScene() {
  const scene = await cardScene();
  const otherOwner = await workspaceActorIn(
    scene.workspaceId,
    scene.organizationId,
    'workspace owner',
  );
  const cardId = await scene.create();
  await command(scene.assignee, cardId, 'start', 0);
  const conflict = async (actor: Actor) =>
    expectStatus(
      as(actor.token)
        .post(`/cards/${cardId}/cancel`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: await refFor(actor, cardId, 0),
          reason: recordSecret(`Reason ${uuidv7()}`),
        }),
      200,
    );
  return { ...scene, otherOwner, cardId, conflict };
}

/**
 * The conflict scene's started card, disputed by its assignee against the start: the owner and a
 * second owner are the active Workspace Owners, so both are told, and neither is the submitter.
 */
async function disputeScene() {
  const scene = await conflictScene();
  const [started] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes
     WHERE card_id = ${scene.cardId}::uuid AND change_type = 'STARTED'`;
  if (started === undefined) throw new Error('The scene has no start change.');
  const dispute = () =>
    expectStatus(
      as(scene.assignee.token)
        .post(`/cards/${scene.cardId}/disputes`)
        .send({
          operationId: uuidv7(),
          targetChangeId: started.id,
          reason: recordSecret(`Reason ${uuidv7()}`),
          expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
        }),
      200,
    );
  return { ...scene, dispute };
}

/**
 * A card the reviewer approved, so the approval is its outcome, in a workspace with a second
 * owner, and the MANUAL case its assignee opened on the start: a registration against the outcome
 * then joins that case and moves the summary's `outcome.finality` (System Design §4.8.3).
 */
async function outcomeScene() {
  const scene = await cardScene();
  const otherOwner = await workspaceActorIn(
    scene.workspaceId,
    scene.organizationId,
    'workspace owner',
  );
  const cardId = await cardAt(scene, ['start', 'submit', 'begin-review']);
  await command(scene.reviewer, cardId, 'approve', 3);
  const [row] = await testDb().prisma.$queryRaw<{ outcome: string; started: string }[]>`
    SELECT c.outcome_change_id AS outcome, ch.id AS started
      FROM cards c JOIN card_changes ch ON ch.card_id = c.id AND ch.change_type = 'STARTED'
     WHERE c.id = ${cardId}::uuid`;
  if (row === undefined) throw new Error('The scene has no outcome.');
  const dispute = (actor: Actor, targetChangeId: string) =>
    expectStatus(
      as(actor.token)
        .post(`/cards/${cardId}/disputes`)
        .send({
          operationId: uuidv7(),
          targetChangeId,
          reason: recordSecret(`Reason ${uuidv7()}`),
          expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
        }),
      200,
    );
  await dispute(scene.assignee, row.started);
  return { ...scene, otherOwner, cardId, outcome: row.outcome, dispute };
}

/** The conflict scene after the owner's cancel opened the case of its card, which nobody handles. */
async function caseScene() {
  const scene = await conflictScene();
  await scene.conflict(scene.owner);
  const [opened] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM dispute_cases WHERE card_id = ${scene.cardId}::uuid`;
  if (opened === undefined) throw new Error('The scene has no case.');
  return { ...scene, caseId: opened.id };
}

interface Actor {
  token: string;
  userId: string;
}

/** A card token for the sender at the version the body is based on, as the API requires. */
const refFor = (actor: Actor, cardId: string, version: number) =>
  cardContextRef(fixtureClient(), actor.userId, cardId, { version });

const command = async (
  actor: Actor,
  cardId: string,
  name: string,
  expectedVersion: number,
  body: Record<string, unknown> = {},
) =>
  expectStatus(
    as(actor.token)
      .post(`/cards/${cardId}/${name}`)
      .send({
        operationId: uuidv7(),
        expectedVersion,
        contextRef: await refFor(actor, cardId, expectedVersion),
        ...body,
      }),
    200,
  );

const SUMMARY = () => ({ workSummary: recordSecret(`Summary ${uuidv7()}`) });

/** The card brought, through the commands, to the status the step needs. */
async function cardAt(
  scene: CardScene,
  steps: readonly ('start' | 'submit' | 'begin-review')[],
): Promise<string> {
  const cardId = await scene.create();
  let version = 0;
  for (const step of steps) {
    const actor = step === 'begin-review' ? scene.reviewer : scene.assignee;
    const body = step === 'submit' ? SUMMARY() : {};
    version = Number(dataOf(await command(actor, cardId, step, version, body)).version);
  }
  return cardId;
}

function cardCommand(
  name: string,
  steps: readonly ('start' | 'submit' | 'begin-review')[],
  actor: 'owner' | 'assignee' | 'reviewer',
  body: () => Record<string, unknown> = () => ({}),
  reviewRequired = true,
) {
  return async (): Promise<Prepared> => {
    const scene = await cardScene(reviewRequired);
    const cardId = await cardAt(scene, steps);
    const sender = scene[actor];
    return {
      boardId: scene.boardId,
      act: () => command(sender, cardId, name, steps.length, body()),
    };
  };
}

// ---------------------------------------------------------------------------------------------
// Jobs.

function windowJob(
  type: 'VERIFY_CHANGE_ANCHOR' | 'FINALIZE_CHANGE_WINDOW',
  changeId: string,
  cardId: string,
): ClaimedJob {
  return {
    id: uuidv7(),
    type,
    payload: { changeId, cardId },
    attempts: 1,
    maxAttempts: 8,
    leaseGeneration: 1n,
  };
}

/** The `CREATED` change of a card: the first change of its history. */
async function createdChangeOf(cardId: string): Promise<string> {
  const [row] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'CREATED'`;
  if (row === undefined) throw new Error('The card has no creation change.');
  return row.id;
}

function jobRunner(): JobRunner {
  const environment = parseEnvironment(process.env);
  if (environment.email === undefined) throw new Error('SMTP_URL and MAIL_FROM must be set.');
  // Its lines may hold addresses; nothing reads them.
  const logger = new ApiLogger(createJsonLogger({ write: () => undefined }, WORKER_SERVICE));
  const handler = createSendEmailHandler({
    prisma: testDb().prisma,
    config: {
      env: {
        publicOrigin: environment.publicOrigin,
        emailedTokenKeys: environment.emailedTokenKeys,
        email: environment.email,
      },
      values: CONFIGURED_VALUES,
    },
    logger,
  });
  return new JobRunner(
    testDb().prisma,
    { current: () => 'ready' },
    { SEND_EMAIL: handler },
    { ...JOB_RUNNER_DEFAULTS, logger },
  );
}

/** A comment of the assignee at version 1; `send` edits or deletes it as its author. */
function commentCommand(send: (actor: Actor, commentId: string) => PromiseLike<Response>) {
  return async (): Promise<Prepared> => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const created = await expectStatus(
      as(scene.assignee.token)
        .post(`/cards/${cardId}/comments`)
        .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) }),
      200,
    );
    const commentId = String(dataOf(created).commentId);
    return {
      boardId: scene.boardId,
      act: () => expectStatus(send(scene.assignee, commentId), 200),
    };
  };
}

/**
 * A comment of the assignee that its author then edits, and a way to send an edit based on the
 * first version: it overlaps that edit, so it is recorded as an objection.
 */
async function commentConflictScene() {
  const scene = await cardScene();
  const cardId = await scene.create();
  const created = await expectStatus(
    as(scene.assignee.token)
      .post(`/cards/${cardId}/comments`)
      .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) }),
    200,
  );
  const commentId = String(dataOf(created).commentId);
  const held = await commentContextRef(fixtureClient(), scene.assignee.userId, commentId, {
    version: 1,
  });
  await expectStatus(
    as(scene.assignee.token)
      .patch(`/comments/${commentId}`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: held,
        body: recordSecret(`Comment ${uuidv7()}`),
      }),
    200,
  );
  const conflict = () =>
    expectStatus(
      as(scene.assignee.token)
        .patch(`/comments/${commentId}`)
        .send({
          operationId: uuidv7(),
          expectedVersionNo: 1,
          contextRef: held,
          body: recordSecret(`Comment ${uuidv7()}`),
        }),
      200,
    );
  return { ...scene, conflict };
}

/**
 * A file the assignee added and then removed, and a way for the owner to send a removal based on
 * the version before that removal: it overlaps the removal, which the assignee made.
 */
/** A card whose assignee added one file at version 1; returns the file's upload attempt. */
async function attachedFile(scene: CardScene, cardId: string): Promise<string> {
  const upload = await expectStatus(
    as(scene.assignee.token)
      .post(`/cards/${cardId}/upload-attempts`)
      .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('Lock path notes\n')),
    200,
  );
  const { uploadAttemptId } = (upload.body as { data: { uploadAttemptId: string } }).data;
  await expectStatus(
    as(scene.assignee.token)
      .post(`/cards/${cardId}/attachments`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: await refFor(scene.assignee, cardId, 0),
        uploadAttemptId,
      }),
    200,
  );
  return uploadAttemptId;
}

async function attachmentConflictScene() {
  const scene = await cardScene();
  const cardId = await scene.create();
  const uploadAttemptId = await attachedFile(scene, cardId);
  const held = await refFor(scene.owner, cardId, 1);
  await expectStatus(
    as(scene.assignee.token)
      .post(`/attachments/${uploadAttemptId}/remove`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 1,
        contextRef: await refFor(scene.assignee, cardId, 1),
      }),
    200,
  );
  const conflict = () =>
    expectStatus(
      as(scene.owner.token)
        .post(`/attachments/${uploadAttemptId}/remove`)
        .send({ operationId: uuidv7(), expectedVersion: 1, contextRef: held }),
      200,
    );
  return { ...scene, conflict };
}

/**
 * A card without review that its assignee added a file to, started and completed, so the
 * completion is its outcome; the assignee's MANUAL case on the start is open. The owner's removal
 * of the file from the started version conflicts with the outcome and joins that case (System
 * Design §4.8.3).
 */
async function attachmentOutcomeScene() {
  const scene = await cardScene(false);
  const cardId = await scene.create();
  const uploadAttemptId = await attachedFile(scene, cardId);
  await command(scene.assignee, cardId, 'start', 1);
  await command(scene.assignee, cardId, 'complete', 2, SUMMARY());
  const [started] = await testDb().prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'STARTED'`;
  if (started === undefined) throw new Error('The scene has no start.');
  await expectStatus(
    as(scene.assignee.token)
      .post(`/cards/${cardId}/disputes`)
      .send({
        operationId: uuidv7(),
        targetChangeId: started.id,
        reason: recordSecret(`Reason ${uuidv7()}`),
        expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
      }),
    200,
  );
  const conflict = async () =>
    expectStatus(
      as(scene.owner.token)
        .post(`/attachments/${uploadAttemptId}/remove`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 2,
          contextRef: await refFor(scene.owner, cardId, 2),
        }),
      200,
    );
  return { ...scene, cardId, conflict };
}

// ---------------------------------------------------------------------------------------------
// One runner per row.

const RUNNERS: Record<PathKey, () => Promise<Prepared>> = {
  'organization.create': async () => {
    const creator = await verifiedAccount();
    return {
      act: () =>
        expectStatus(as(creator.token).post('/organizations').send({ name: uniqueName() }), 201),
    };
  },
  'organization.update': async () => {
    const { owner, organizationId } = await organizationScene();
    return {
      act: () =>
        expectStatus(
          as(owner.token).patch(`/organizations/${organizationId}`).send({ name: uniqueName() }),
          200,
        ),
    };
  },
  'membership.remove (organization)': organizationMembership('remove'),
  'membership.deactivate (organization)': organizationMembership('deactivate'),
  'membership.reactivate (organization)': organizationMembership('reactivate'),
  'membership.remove (organization, handler)': async () => {
    const { owner, organizationId, handler } = await handlerScene();
    return {
      act: () =>
        expectStatus(
          as(owner.token).post(organizationMember(organizationId, handler.episodeId, 'remove')),
          200,
        ),
    };
  },
  'membership.remove (workspace, handler)': async () => {
    const { workspaceId, handler, workspaceOwner } = await handlerScene();
    return {
      act: () =>
        expectStatus(
          as(workspaceOwner.token).post(
            workspaceMember(workspaceId, handler.workspaceEpisodeId, 'remove'),
          ),
          200,
        ),
    };
  },
  'membership.leave (organization)': async () => {
    const { organizationId, member } = await memberScene();
    return {
      act: () => expectStatus(as(member.token).post(`/organizations/${organizationId}/leave`), 204),
    };
  },
  'membership.remove (workspace)': workspaceMembership('remove'),
  'membership.deactivate (workspace)': workspaceMembership('deactivate'),
  'membership.reactivate (workspace)': workspaceMembership('reactivate'),
  'membership.leave (workspace)': async () => {
    const { workspaceId, member } = await memberScene();
    return {
      act: () => expectStatus(as(member.token).post(`/workspaces/${workspaceId}/leave`), 204),
    };
  },
  'invitation.create (organization)': invitationCreate('organization', false),
  'invitation.create (organization, pending)': invitationCreate('organization', true),
  'invitation.create (workspace)': invitationCreate('workspace', false),
  'invitation.create (workspace, pending)': invitationCreate('workspace', true),
  'invitation.cancel (organization)': invitationCommand('organization', 'cancel'),
  'invitation.cancel (workspace)': invitationCommand('workspace', 'cancel'),
  'invitation.resend (organization)': invitationCommand('organization', 'resend'),
  'invitation.resend (workspace)': invitationCommand('workspace', 'resend'),
  'invitation.accept (organization)': invitationAccept('organization'),
  'invitation.accept (workspace)': invitationAccept('workspace'),
  'workspace.create': async () => {
    const { owner, organizationId } = await organizationScene();
    return {
      act: () =>
        expectStatus(
          as(owner.token)
            .post(`/organizations/${organizationId}/workspaces`)
            .send({ name: uniqueName() }),
          201,
        ),
    };
  },
  'workspace.update': async () => {
    const { workspaceId, workspaceOwner } = await workspaceOwnerScene();
    return {
      act: () =>
        expectStatus(
          as(workspaceOwner.token).patch(`/workspaces/${workspaceId}`).send({ name: uniqueName() }),
          200,
        ),
    };
  },
  'workspace.labels': async () => {
    const { workspaceId, workspaceOwner } = await workspaceOwnerScene();
    return {
      act: () =>
        expectStatus(
          as(workspaceOwner.token)
            .patch(`/workspaces/${workspaceId}/status-labels`)
            .send({ labels: { TO_DO: recordSecret(`Label ${uuidv7().slice(-8)}`) } }),
          200,
        ),
    };
  },
  'workspace.reviewer_grant': async () => {
    const { workspaceId, member, workspaceOwner } = await workspaceOwnerScene();
    const path = workspaceMember(workspaceId, member.workspaceEpisodeId, 'grant-reviewer');
    return { act: () => expectStatus(as(workspaceOwner.token).post(path), 200) };
  },
  'workspace.reviewer_revoke': async () => {
    const { workspaceId, member, workspaceOwner } = await workspaceOwnerScene();
    const path = (name: string) => workspaceMember(workspaceId, member.workspaceEpisodeId, name);
    await expectStatus(as(workspaceOwner.token).post(path('grant-reviewer')), 200);
    return { act: () => expectStatus(as(workspaceOwner.token).post(path('revoke-reviewer')), 200) };
  },
  'board.create': async () => {
    const { workspaceId, workspaceOwner } = await workspaceOwnerScene();
    return {
      act: () =>
        expectStatus(
          as(workspaceOwner.token)
            .post(`/workspaces/${workspaceId}/boards`)
            .send({ name: uniqueBoardName() }),
          201,
        ),
    };
  },
  'board.update': async () => {
    const { boardId, owner } = await cardScene();
    return {
      boardId,
      act: () =>
        expectStatus(
          as(owner.token).patch(`/boards/${boardId}`).send({ name: uniqueBoardName() }),
          200,
        ),
    };
  },
  'board.archive': async () => {
    const { workspaceId, boardId, owner } = await cardScene();
    await insertFinishedCard(fixtureClient(), { boardId, workspaceId, userId: owner.userId });
    return {
      boardId,
      act: () => expectStatus(as(owner.token).post(`/boards/${boardId}/archive`), 200),
    };
  },
  'board.restore': async () => {
    const { boardId, owner } = await cardScene();
    await expectStatus(as(owner.token).post(`/boards/${boardId}/archive`), 200);
    return {
      boardId,
      act: () => expectStatus(as(owner.token).post(`/boards/${boardId}/restore`), 200),
    };
  },
  'board.preference': async () => {
    const { boardId, assignee } = await cardScene();
    return {
      boardId,
      act: () =>
        expectStatus(
          api()
            .put(`/boards/${boardId}/preference`)
            .set('Cookie', cookie(assignee.token))
            .send({ sortMode: 'AUTOMATIC' }),
          200,
        ),
    };
  },
  'auth.register': () =>
    Promise.resolve({
      act: () =>
        expectStatus(
          api()
            .post('/auth/register')
            .send({ name: 'Lock Path', email: fakeEmail(), password: PASSWORD }),
          201,
        ),
    }),
  'auth.login': async () => {
    const { email } = await verifiedAccount();
    return { act: () => expectStatus(signIn(email), 200) };
  },
  'auth.logout': async () => {
    const { token } = await verifiedAccount();
    return { act: () => expectStatus(as(token).post('/auth/logout'), 204) };
  },
  'auth.email-verification.confirm': async () => {
    const { userId } = await account();
    const token = await latestToken(userId, 'EMAIL_VERIFICATION');
    return {
      act: () => expectStatus(api().post('/auth/email-verification/confirm').send({ token }), 204),
    };
  },
  'auth.email-verification.resend': async () => {
    const { token } = await account();
    return { act: () => expectStatus(as(token).post('/me/email-verification'), 202) };
  },
  'auth.password-reset.request': async () => {
    const { email } = await verifiedAccount();
    return { act: () => expectStatus(api().post('/auth/password-reset').send({ email }), 202) };
  },
  'auth.password-reset.confirm': async () => {
    const { userId, email } = await verifiedAccount();
    await expectStatus(api().post('/auth/password-reset').send({ email }), 202);
    const token = await latestToken(userId, 'PASSWORD_RESET');
    return {
      act: () =>
        expectStatus(
          api().post('/auth/password-reset/confirm').send({ token, newPassword: NEW_PASSWORD }),
          204,
        ),
    };
  },
  'auth.password.change': async () => {
    const { token } = await verifiedAccount();
    return {
      act: () =>
        expectStatus(
          api()
            .put('/me/password')
            .set('Cookie', cookie(token))
            .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
          204,
        ),
    };
  },
  'auth.password.add': async () => {
    const { token } = await googleOnlyUser();
    return {
      act: () =>
        expectStatus(as(token).post('/me/password').send({ newPassword: NEW_PASSWORD }), 204),
    };
  },
  'auth.google.link-start': async () => {
    const { token } = await verifiedAccount();
    return {
      act: () =>
        expectStatus(api().post('/me/google-link/start').set('Cookie', cookie(token)), 200),
    };
  },
  'auth.google.link': async () => {
    const { token } = await verifiedAccount();
    const started = await expectStatus(
      api().post('/me/google-link/start').set('Cookie', cookie(token)),
      200,
    );
    const nonce = recordSecret(String(dataOf(started).nonce));
    const idToken = await googleIdToken({ sub: fakeSubject(), email: gmailAddress(), nonce });
    return {
      act: () =>
        expectStatus(
          api().post('/me/google-link').set('Cookie', cookie(token)).send({ idToken }),
          200,
        ),
    };
  },
  'auth.google (new account)': async () => {
    const idToken = await googleIdToken({ sub: fakeSubject(), email: gmailAddress() });
    return { act: () => expectStatus(api().post('/auth/google').send({ idToken }), 201) };
  },
  'auth.google (existing account)': async () => {
    const { userId } = await googleOnlyUser();
    const idToken = await googleIdToken({
      sub: `fake-google-subject-${userId}`,
      email: gmailAddress(),
    });
    return { act: () => expectStatus(api().post('/auth/google').send({ idToken }), 200) };
  },
  'jobs.claim': () => Promise.resolve({ act: () => jobRunner().runOnce() }),
  'job.SEND_EMAIL': async () => {
    // Registration enqueues the verification email this run claims and sends to Mailpit.
    await account();
    const runner = jobRunner();
    return {
      act: async () => {
        expect(await runner.runOnce()).toBeGreaterThan(0);
      },
    };
  },
  'job.VERIFY_CHANGE_ANCHOR': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const changeId = await createdChangeOf(cardId);
    return {
      boardId: scene.boardId,
      act: async () => {
        const handler = createVerifyChangeAnchorHandler({ prisma: testDb().prisma });
        expect(await handler(windowJob('VERIFY_CHANGE_ANCHOR', changeId, cardId))).toEqual({
          outcome: 'succeeded',
        });
      },
    };
  },
  'job.VERIFY_CHANGE_ANCHOR (summary-visible extension)': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    await command(scene.owner, cardId, 'cancel', 0, { reason: recordSecret(`Reason ${uuidv7()}`) });
    // The cancellation is the card's outcome; a deadline earlier than its commit + 168 h is one
    // the anchor moves, as a commit held past the grace leaves it (V-16).
    await fixtureClient().query(
      `UPDATE card_changes SET dispute_closes_at = now() + interval '167 hours'
        WHERE id = (SELECT outcome_change_id FROM cards WHERE id = $1)`,
      [cardId],
    );
    const [card] = await testDb().prisma.$queryRaw<{ outcome: string }[]>`
      SELECT outcome_change_id AS outcome FROM cards WHERE id = ${cardId}::uuid`;
    const changeId = card?.outcome ?? '';
    return {
      boardId: scene.boardId,
      act: async () => {
        const handler = createVerifyChangeAnchorHandler({ prisma: testDb().prisma });
        expect(await handler(windowJob('VERIFY_CHANGE_ANCHOR', changeId, cardId))).toEqual({
          outcome: 'succeeded',
        });
      },
    };
  },
  'job.FINALIZE_CHANGE_WINDOW': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    // The cancellation is the card's outcome change: finalizing it moves the board revision.
    await expectStatus(
      as(scene.owner.token)
        .post(`/cards/${cardId}/cancel`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: await refFor(scene.owner, cardId, 0),
          reason: recordSecret(`Reason ${uuidv7()}`),
        }),
      200,
    );
    const [outcome] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM card_changes WHERE card_id = ${cardId}::uuid AND change_type = 'CANCELLED'`;
    if (outcome === undefined) throw new Error('The card has no cancellation.');
    await fixtureClient().query(
      `UPDATE card_changes
          SET persisted_at = now() - interval '169 hours',
              dispute_closes_at = now() - interval '1 hour', anchor_verified = true
        WHERE id = $1`,
      [outcome.id],
    );
    return {
      boardId: scene.boardId,
      act: async () => {
        const handler = createFinalizeChangeWindowHandler({ prisma: testDb().prisma });
        expect(await handler(windowJob('FINALIZE_CHANGE_WINDOW', outcome.id, cardId))).toEqual({
          outcome: 'succeeded',
        });
      },
    };
  },
  'job.FINALIZE_CHANGE_WINDOW (purge authorization)': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    await command(scene.owner, cardId, 'request-deletion', 0, {});
    const [request] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT change_id AS id FROM card_deletion_requests WHERE card_id = ${cardId}::uuid`;
    if (request === undefined) throw new Error('The card has no deletion request.');
    await fixtureClient().query(
      `UPDATE card_changes
          SET persisted_at = now() - interval '169 hours',
              dispute_closes_at = now() - interval '1 hour', anchor_verified = true
        WHERE id = $1`,
      [request.id],
    );
    return {
      boardId: scene.boardId,
      act: async () => {
        const handler = createFinalizeChangeWindowHandler({ prisma: testDb().prisma });
        expect(await handler(windowJob('FINALIZE_CHANGE_WINDOW', request.id, cardId))).toEqual({
          outcome: 'succeeded',
        });
      },
    };
  },
  'job.CHECK_DELETION_JOURNAL': async () => {
    await insertCardDeletionRecord(fixtureClient());
    // The journal is a stub here, as for the purge: this table is about locks.
    const handler = createCheckDeletionJournalHandler({
      prisma: testDb().prisma,
      operations: { exists: () => Promise.resolve(true) },
      journal: CONFIGURED_VALUES.deletionJournal,
      logger: new ApiLogger(createJsonLogger({ write: () => undefined }, WORKER_SERVICE)),
    });
    const job = {
      id: uuidv7(),
      type: 'CHECK_DELETION_JOURNAL',
      payload: {},
      attempts: 1,
      maxAttempts: 8,
      leaseGeneration: 1n,
    } as const;
    return {
      act: async () => {
        expect(await handler(job)).toEqual({ outcome: 'succeeded' });
      },
    };
  },
  'restore.replay': async () => {
    const { organizationId, handler } = await handlerScene();
    // The tool's replay step alone: step 1 of the tool would revoke the sessions of other rows.
    const entry = {
      type: 'MEMBERSHIP_ENDED',
      occurredAt: new Date(),
      userId: handler.userId,
      organizationId,
      membershipId: String(handler.episodeId),
    } as const;
    return {
      act: () =>
        runInTransaction(testDb().prisma, (context) => replayRevocations(context, [entry]), {
          label: 'restore.replay',
        }),
    };
  },
  'restore.purge': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const intent = JSON.stringify({
      cardId,
      workspaceId: uuidv7(),
      requestedByUserId: scene.owner.userId,
      authorizedAt: new Date().toISOString(),
      jobId: uuidv7(),
    });
    return {
      boardId: scene.boardId,
      act: async () => {
        // The journal is a stub here, as in the purge job's row.
        const purged = await purgeJournaledCards(
          {
            prisma: testDb().prisma,
            storage: appGet(StorageService),
            operations: {
              get: () =>
                Promise.resolve({
                  body: Readable.from([Buffer.from(intent)]),
                  contentLength: intent.length,
                  contentType: 'application/json',
                  contentRange: undefined,
                }),
              put: () => Promise.resolve(),
            },
            journal: CONFIGURED_VALUES.deletionJournal,
          },
          { keys: [`deletion-journal/${cardId}/intent`], hidden: [] },
        );
        expect(purged).toBe(1);
      },
    };
  },
  'restore.anchors': async () => {
    const scene = await cardScene();
    await scene.create();
    return {
      act: async () => {
        expect(await applySnapshotRule(testDb().prisma, new Date())).toBeGreaterThan(0);
      },
    };
  },
  'job.PURGE_CARD': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    await command(scene.owner, cardId, 'request-deletion', 0, {});
    const [request] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT change_id AS id FROM card_deletion_requests WHERE card_id = ${cardId}::uuid`;
    if (request === undefined) throw new Error('The card has no deletion request.');
    await fixtureClient().query(
      `UPDATE card_changes
          SET persisted_at = now() - interval '169 hours',
              dispute_closes_at = now() - interval '1 hour', anchor_verified = true
        WHERE id = $1`,
      [request.id],
    );
    const finalizer = createFinalizeChangeWindowHandler({ prisma: testDb().prisma });
    expect(await finalizer(windowJob('FINALIZE_CHANGE_WINDOW', request.id, cardId))).toEqual({
      outcome: 'succeeded',
    });
    await moveAuthorization(cardId, 7);
    const claimed = await claimPurgeJob(cardId);
    return {
      boardId: scene.boardId,
      act: async () => {
        // The journal is a stub here: this table is about locks, and a real put would leave a
        // locked object in the operations bucket for 30 days.
        const handler = createPurgeCardHandler({
          prisma: testDb().prisma,
          storage: appGet(StorageService),
          operations: { put: () => Promise.resolve() },
          journal: CONFIGURED_VALUES.deletionJournal,
        });
        expect(await handler(claimed)).toEqual({ outcome: 'succeeded' });
      },
    };
  },
  'job.CLEAN_UPLOAD_ATTEMPT': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const upload = await expectStatus(
      as(scene.assignee.token)
        .post(`/cards/${cardId}/upload-attempts`)
        .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('Lock path notes\n')),
      200,
    );
    const { uploadAttemptId } = (upload.body as { data: { uploadAttemptId: string } }).data;
    // Past its expiry and the drain margin, so the run expires it.
    await fixtureClient().query(
      `UPDATE upload_attempts SET expires_at = now() - interval '7 minutes' WHERE id = $1`,
      [uploadAttemptId],
    );
    return {
      boardId: scene.boardId,
      act: async () => {
        const handler = createCleanUploadAttemptHandler({
          prisma: testDb().prisma,
          storage: appGet(StorageService),
        });
        const job: ClaimedJob = {
          id: uuidv7(),
          type: 'CLEAN_UPLOAD_ATTEMPT',
          payload: { uploadAttemptId, cardId },
          attempts: 1,
          maxAttempts: 8,
          leaseGeneration: 1n,
        };
        expect(await handler(job)).toEqual({ outcome: 'succeeded' });
      },
    };
  },
  'job.CLEAN_RETAINED_FILE': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    // A removed file whose removal is final, on a card with no case: the run purges it.
    const { attachmentId, removedChangeId } = await insertAttachment(fixtureClient(), {
      cardId,
      state: 'REMOVED',
      withRemoval: true,
    });
    await setChangeWindow(fixtureClient(), removedChangeId ?? '', { finality: 'FINAL' });
    return {
      boardId: scene.boardId,
      act: async () => {
        const handler = createCleanRetainedFileHandler({
          prisma: testDb().prisma,
          storage: appGet(StorageService),
        });
        const job: ClaimedJob = {
          id: uuidv7(),
          type: 'CLEAN_RETAINED_FILE',
          payload: { attachmentId, cardId },
          attempts: 1,
          maxAttempts: 8,
          leaseGeneration: 1n,
        };
        expect(await handler(job)).toEqual({ outcome: 'succeeded' });
        const [file] = await testDb().prisma.$queryRaw<{ state: string }[]>`
          SELECT state::text AS state FROM attachments WHERE id = ${attachmentId}::uuid`;
        expect(file?.state).toBe('PURGED');
      },
    };
  },
  'operation.reconcile': async () => {
    const { token } = await verifiedAccount();
    return { act: () => expectStatus(as(token).post(`/operations/${uuidv7()}/reconcile`), 200) };
  },
  'notification.read': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const { notificationId } = await insertNotification(fixtureClient(), {
      recipientUserId: scene.assignee.userId,
      cardId,
    });
    return {
      act: () =>
        expectStatus(as(scene.assignee.token).post(`/notifications/${notificationId}/read`), 200),
    };
  },
  'card.create': async () => {
    const scene = await cardScene();
    return {
      boardId: scene.boardId,
      act: () =>
        expectStatus(
          as(scene.owner.token).post(`/boards/${scene.boardId}/cards`).send(scene.createBody()),
          200,
        ),
    };
  },
  'card.start': cardCommand('start', [], 'assignee'),
  'card.submit': cardCommand('submit', ['start'], 'assignee', SUMMARY),
  'card.complete': cardCommand('complete', ['start'], 'assignee', SUMMARY, false),
  'card.begin-review': cardCommand('begin-review', ['start', 'submit'], 'reviewer'),
  'card.request-revision': cardCommand(
    'request-revision',
    ['start', 'submit', 'begin-review'],
    'reviewer',
    () => ({ reason: recordSecret(`Reason ${uuidv7()}`) }),
  ),
  'card.approve': cardCommand('approve', ['start', 'submit', 'begin-review'], 'reviewer'),
  'card.cancel': cardCommand('cancel', [], 'owner', () => ({
    reason: recordSecret(`Reason ${uuidv7()}`),
  })),
  'card.request-deletion': cardCommand('request-deletion', [], 'owner'),
  'card.edit-metadata': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    return {
      boardId: scene.boardId,
      act: async () =>
        expectStatus(
          as(scene.owner.token)
            .patch(`/cards/${cardId}`)
            .send({
              operationId: uuidv7(),
              expectedVersion: 0,
              contextRef: await refFor(scene.owner, cardId, 0),
              priority: 'HIGH',
            }),
          200,
        ),
    };
  },
  'card.replace-assignment': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const next = await workspaceActorIn(
      scene.workspaceId,
      scene.organizationId,
      'workspace member',
    );
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
        WHERE id = $1`,
      [scene.assignee.workspaceEpisodeId],
    );
    return {
      boardId: scene.boardId,
      act: () =>
        command(scene.owner, cardId, 'replace-assignment', 0, {
          role: 'ASSIGNEE',
          newUserId: next.userId,
        }),
    };
  },
  'card.move': async () => {
    const scene = await cardScene();
    const first = await scene.create();
    await scene.create();
    const last = await scene.create();
    const revision = await boardRevision(scene.boardId);
    return {
      boardId: scene.boardId,
      columnCards: 3,
      act: () =>
        expectStatus(
          as(scene.owner.token).post(`/cards/${last}/move`).send({
            operationId: uuidv7(),
            boardRevision: revision,
            previousCardId: null,
            nextCardId: first,
          }),
          200,
        ),
    };
  },
  'card.conflict.open': async () => {
    const scene = await conflictScene();
    return { boardId: scene.boardId, act: () => scene.conflict(scene.owner) };
  },
  'card.conflict.join': async () => {
    const scene = await conflictScene();
    await scene.conflict(scene.owner);
    return { boardId: scene.boardId, act: () => scene.conflict(scene.otherOwner) };
  },
  'card.conflict.join (outcome)': async () => {
    const scene = await outcomeScene();
    // A cancellation from the version before the approval conflicts with the approval.
    return {
      boardId: scene.boardId,
      act: () =>
        command(scene.owner, scene.cardId, 'cancel', 3, {
          reason: recordSecret(`Reason ${uuidv7()}`),
        }),
    };
  },
  'card.dispute': async () => {
    const scene = await disputeScene();
    return { boardId: scene.boardId, act: () => scene.dispute() };
  },
  'card.dispute (join)': async () => {
    const scene = await disputeScene();
    await scene.conflict(scene.owner);
    return { boardId: scene.boardId, act: () => scene.dispute() };
  },
  'card.dispute (join, outcome)': async () => {
    const scene = await outcomeScene();
    return { boardId: scene.boardId, act: () => scene.dispute(scene.reviewer, scene.outcome) };
  },
  'case.claim': async () => {
    const scene = await caseScene();
    return {
      boardId: scene.boardId,
      act: () =>
        expectStatus(
          as(scene.otherOwner.token)
            .post(`/cases/${scene.caseId}/claim`)
            .send({ operationId: uuidv7() }),
          200,
        ),
    };
  },
  'case.transfer': async () => {
    const scene = await caseScene();
    await expectStatus(
      as(scene.owner.token).post(`/cases/${scene.caseId}/claim`).send({ operationId: uuidv7() }),
      200,
    );
    return {
      boardId: scene.boardId,
      act: () =>
        expectStatus(
          as(scene.owner.token)
            .post(`/cases/${scene.caseId}/transfer`)
            .send({ operationId: uuidv7(), toUserId: scene.otherOwner.userId }),
          200,
        ),
    };
  },
  'case.resolve': async () => {
    const scene = await caseScene();
    await expectStatus(
      as(scene.owner.token).post(`/cases/${scene.caseId}/claim`).send({ operationId: uuidv7() }),
      200,
    );
    const [objection] = await testDb().prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM dispute_objections WHERE case_id = ${scene.caseId}::uuid`;
    const outcomes = [{ objectionId: objection?.id, outcome: 'PRESERVE_SAVED' }];
    const preview = dataOf(
      await expectStatus(
        as(scene.owner.token).post(`/cases/${scene.caseId}/preview`).send({ outcomes }),
        200,
      ),
    );
    return {
      boardId: scene.boardId,
      act: () =>
        expectStatus(
          as(scene.owner.token)
            .post(`/cases/${scene.caseId}/resolve`)
            .send({
              operationId: uuidv7(),
              caseRevision: preview.caseRevision,
              outcomes,
              reason: recordSecret(`Reason ${uuidv7()}`),
              confirmedImpact: preview.impact,
            }),
          200,
        ),
    };
  },
  'card.replace-assignment (repair)': async () => {
    const scene = await caseScene();
    await expectStatus(
      as(scene.owner.token).post(`/cases/${scene.caseId}/claim`).send({ operationId: uuidv7() }),
      200,
    );
    const next = await workspaceActorIn(
      scene.workspaceId,
      scene.organizationId,
      'workspace member',
    );
    await fixtureClient().query(
      `UPDATE workspace_memberships SET status = 'ENDED', end_reason = 'LEFT', ended_at = now()
        WHERE id = $1`,
      [scene.assignee.workspaceEpisodeId],
    );
    return {
      boardId: scene.boardId,
      act: () =>
        command(scene.owner, scene.cardId, 'replace-assignment', 1, {
          role: 'ASSIGNEE',
          newUserId: next.userId,
        }),
    };
  },
  'comment.create': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    return {
      boardId: scene.boardId,
      act: () =>
        expectStatus(
          as(scene.assignee.token)
            .post(`/cards/${cardId}/comments`)
            .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) }),
          200,
        ),
    };
  },
  'comment.edit': commentCommand(async (actor, commentId) =>
    as(actor.token)
      .patch(`/comments/${commentId}`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: await commentContextRef(fixtureClient(), actor.userId, commentId, {
          version: 1,
        }),
        body: recordSecret(`Comment ${uuidv7()}`),
      }),
  ),
  'comment.delete': commentCommand(async (actor, commentId) =>
    as(actor.token)
      .post(`/comments/${commentId}/delete`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: await commentContextRef(fixtureClient(), actor.userId, commentId, {
          version: 1,
        }),
      }),
  ),
  'comment.conflict.open': async () => {
    const scene = await commentConflictScene();
    return { boardId: scene.boardId, act: () => scene.conflict() };
  },
  'comment.conflict.join': async () => {
    const scene = await commentConflictScene();
    await scene.conflict();
    return { boardId: scene.boardId, act: () => scene.conflict() };
  },
  'attachment.conflict.open': async () => {
    const scene = await attachmentConflictScene();
    return { boardId: scene.boardId, act: () => scene.conflict() };
  },
  'attachment.conflict.join': async () => {
    const scene = await attachmentConflictScene();
    await scene.conflict();
    return { boardId: scene.boardId, act: () => scene.conflict() };
  },
  'attachment.conflict.join (outcome)': async () => {
    const scene = await attachmentOutcomeScene();
    return { boardId: scene.boardId, act: () => scene.conflict() };
  },
  'attachment.upload': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    return {
      boardId: scene.boardId,
      act: () =>
        expectStatus(
          as(scene.assignee.token)
            .post(`/cards/${cardId}/upload-attempts`)
            .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from('Lock path notes\n')),
          200,
        ),
    };
  },
  'attachment.finalize': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const upload = await expectStatus(
      as(scene.assignee.token)
        .post(`/cards/${cardId}/upload-attempts`)
        .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('Lock path notes\n')),
      200,
    );
    const { uploadAttemptId } = (upload.body as { data: { uploadAttemptId: string } }).data;
    return {
      boardId: scene.boardId,
      act: async () =>
        expectStatus(
          as(scene.assignee.token)
            .post(`/cards/${cardId}/attachments`)
            .send({
              operationId: uuidv7(),
              expectedVersion: 0,
              contextRef: await refFor(scene.assignee, cardId, 0),
              uploadAttemptId,
            }),
          200,
        ),
    };
  },
  'attachment.remove': async () => {
    const scene = await cardScene();
    const cardId = await scene.create();
    const upload = await expectStatus(
      as(scene.assignee.token)
        .post(`/cards/${cardId}/upload-attempts`)
        .query({ filename: recordSecret(`notes-${uuidv7()}.txt`) })
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('Lock path notes\n')),
      200,
    );
    const { uploadAttemptId } = (upload.body as { data: { uploadAttemptId: string } }).data;
    await expectStatus(
      as(scene.assignee.token)
        .post(`/cards/${cardId}/attachments`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: await refFor(scene.assignee, cardId, 0),
          uploadAttemptId,
        }),
      200,
    );
    return {
      boardId: scene.boardId,
      act: async () =>
        expectStatus(
          as(scene.assignee.token)
            .post(`/attachments/${uploadAttemptId}/remove`)
            .send({
              operationId: uuidv7(),
              expectedVersion: 1,
              contextRef: await refFor(scene.assignee, cardId, 1),
            }),
          200,
        ),
    };
  },
};

/** The route each row's runner sends, or the job type its run handles; `jobs.claim` is the claim. */
const ROUTES: Record<PathKey, string> = {
  'organization.create': 'POST /organizations',
  'organization.update': 'PATCH /organizations/:organizationId',
  'membership.remove (organization)':
    'POST /organizations/:organizationId/members/:membershipId/remove',
  'membership.deactivate (organization)':
    'POST /organizations/:organizationId/members/:membershipId/deactivate',
  'membership.reactivate (organization)':
    'POST /organizations/:organizationId/members/:membershipId/reactivate',
  'membership.remove (organization, handler)':
    'POST /organizations/:organizationId/members/:membershipId/remove',
  'membership.leave (organization)': 'POST /organizations/:organizationId/leave',
  'membership.remove (workspace)': 'POST /workspaces/:workspaceId/members/:membershipId/remove',
  'membership.deactivate (workspace)':
    'POST /workspaces/:workspaceId/members/:membershipId/deactivate',
  'membership.reactivate (workspace)':
    'POST /workspaces/:workspaceId/members/:membershipId/reactivate',
  'membership.remove (workspace, handler)':
    'POST /workspaces/:workspaceId/members/:membershipId/remove',
  'membership.leave (workspace)': 'POST /workspaces/:workspaceId/leave',
  'invitation.create (organization)': 'POST /organizations/:organizationId/invitations',
  'invitation.create (organization, pending)': 'POST /organizations/:organizationId/invitations',
  'invitation.create (workspace)': 'POST /workspaces/:workspaceId/invitations',
  'invitation.create (workspace, pending)': 'POST /workspaces/:workspaceId/invitations',
  'invitation.cancel (organization)':
    'POST /organizations/:organizationId/invitations/:invitationId/cancel',
  'invitation.cancel (workspace)': 'POST /workspaces/:workspaceId/invitations/:invitationId/cancel',
  'invitation.resend (organization)':
    'POST /organizations/:organizationId/invitations/:invitationId/resend',
  'invitation.resend (workspace)': 'POST /workspaces/:workspaceId/invitations/:invitationId/resend',
  'invitation.accept (organization)': 'POST /invitations/accept',
  'invitation.accept (workspace)': 'POST /invitations/accept',
  'workspace.create': 'POST /organizations/:organizationId/workspaces',
  'workspace.update': 'PATCH /workspaces/:workspaceId',
  'workspace.labels': 'PATCH /workspaces/:workspaceId/status-labels',
  'workspace.reviewer_grant': 'POST /workspaces/:workspaceId/members/:membershipId/grant-reviewer',
  'workspace.reviewer_revoke':
    'POST /workspaces/:workspaceId/members/:membershipId/revoke-reviewer',
  'board.create': 'POST /workspaces/:workspaceId/boards',
  'board.update': 'PATCH /boards/:boardId',
  'board.archive': 'POST /boards/:boardId/archive',
  'board.restore': 'POST /boards/:boardId/restore',
  'board.preference': 'PUT /boards/:boardId/preference',
  'auth.register': 'POST /auth/register',
  'auth.login': 'POST /auth/login',
  'auth.logout': 'POST /auth/logout',
  'auth.email-verification.confirm': 'POST /auth/email-verification/confirm',
  'auth.email-verification.resend': 'POST /me/email-verification',
  'auth.password-reset.request': 'POST /auth/password-reset',
  'auth.password-reset.confirm': 'POST /auth/password-reset/confirm',
  'auth.password.change': 'PUT /me/password',
  'auth.password.add': 'POST /me/password',
  'auth.google.link-start': 'POST /me/google-link/start',
  'auth.google.link': 'POST /me/google-link',
  'auth.google (new account)': 'POST /auth/google',
  'auth.google (existing account)': 'POST /auth/google',
  'jobs.claim': 'job claim',
  'job.SEND_EMAIL': 'job SEND_EMAIL',
  'job.VERIFY_CHANGE_ANCHOR': 'job VERIFY_CHANGE_ANCHOR',
  'job.VERIFY_CHANGE_ANCHOR (summary-visible extension)': 'job VERIFY_CHANGE_ANCHOR',
  'job.FINALIZE_CHANGE_WINDOW': 'job FINALIZE_CHANGE_WINDOW',
  'job.FINALIZE_CHANGE_WINDOW (purge authorization)': 'job FINALIZE_CHANGE_WINDOW',
  'job.CLEAN_UPLOAD_ATTEMPT': 'job CLEAN_UPLOAD_ATTEMPT',
  'job.CLEAN_RETAINED_FILE': 'job CLEAN_RETAINED_FILE',
  'job.PURGE_CARD': 'job PURGE_CARD',
  'job.CHECK_DELETION_JOURNAL': 'job CHECK_DELETION_JOURNAL',
  'restore.replay': 'tool restore',
  'restore.purge': 'tool restore',
  'restore.anchors': 'tool restore',
  'operation.reconcile': 'POST /operations/:operationId/reconcile',
  'notification.read': 'POST /notifications/:notificationId/read',
  'card.create': 'POST /boards/:boardId/cards',
  'card.start': 'POST /cards/:cardId/start',
  'card.submit': 'POST /cards/:cardId/submit',
  'card.complete': 'POST /cards/:cardId/complete',
  'card.begin-review': 'POST /cards/:cardId/begin-review',
  'card.request-revision': 'POST /cards/:cardId/request-revision',
  'card.approve': 'POST /cards/:cardId/approve',
  'card.cancel': 'POST /cards/:cardId/cancel',
  'card.request-deletion': 'POST /cards/:cardId/request-deletion',
  'card.edit-metadata': 'PATCH /cards/:cardId',
  'card.replace-assignment': 'POST /cards/:cardId/replace-assignment',
  'card.move': 'POST /cards/:cardId/move',
  'card.conflict.open': 'POST /cards/:cardId/cancel',
  'card.conflict.join': 'POST /cards/:cardId/cancel',
  'card.conflict.join (outcome)': 'POST /cards/:cardId/cancel',
  'card.dispute': 'POST /cards/:cardId/disputes',
  'card.dispute (join)': 'POST /cards/:cardId/disputes',
  'card.dispute (join, outcome)': 'POST /cards/:cardId/disputes',
  'case.claim': 'POST /cases/:caseId/claim',
  'case.transfer': 'POST /cases/:caseId/transfer',
  'case.resolve': 'POST /cases/:caseId/resolve',
  'card.replace-assignment (repair)': 'POST /cards/:cardId/replace-assignment',
  'comment.create': 'POST /cards/:cardId/comments',
  'comment.edit': 'PATCH /comments/:commentId',
  'comment.delete': 'POST /comments/:commentId/delete',
  'attachment.upload': 'POST /cards/:cardId/upload-attempts',
  'attachment.finalize': 'POST /cards/:cardId/attachments',
  'attachment.remove': 'POST /attachments/:attachmentId/remove',
  'comment.conflict.open': 'PATCH /comments/:commentId',
  'comment.conflict.join': 'PATCH /comments/:commentId',
  'attachment.conflict.open': 'POST /attachments/:attachmentId/remove',
  'attachment.conflict.join': 'POST /attachments/:attachmentId/remove',
  'attachment.conflict.join (outcome)': 'POST /attachments/:attachmentId/remove',
};

type ModuleEntry = { readonly module?: unknown; readonly imports?: unknown[] } | undefined;

/**
 * POST routes that write nothing, so they take no lock and have no row: the decision's preview
 * reads one snapshot (System Design §4.5) and is proven by its own spec.
 */
const READ_ONLY_POSTS: readonly string[] = ['POST /cases/:caseId/preview'];

/** Every route of the application that is not a GET, as `METHOD /path`, read from Nest's metadata. */
function writeRoutes(): string[] {
  const routes: string[] = [];
  const seen = new Set<unknown>();
  const join = (...parts: (string | undefined)[]) =>
    '/' +
    parts
      .map((part) => (part ?? '').replace(/^\/+|\/+$/g, ''))
      .filter((part) => part !== '')
      .join('/');
  const visit = (entry: unknown): void => {
    // A dynamic module is an object naming its class; its own imports come with it.
    const dynamic =
      typeof entry === 'object' && entry !== null ? (entry as ModuleEntry) : undefined;
    const target = dynamic?.module ?? entry;
    if (typeof target !== 'function' || seen.has(target)) return;
    seen.add(target);
    const metadata = (key: string) => (Reflect.getMetadata(key, target) ?? []) as unknown[];
    for (const imported of [...metadata(MODULE_METADATA.IMPORTS), ...(dynamic?.imports ?? [])]) {
      visit(imported);
    }
    for (const controller of metadata(MODULE_METADATA.CONTROLLERS) as (new () => object)[]) {
      const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string | undefined;
      const prototype = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (path === undefined || method === undefined || method === RequestMethod.GET) continue;
        const route = `${RequestMethod[method]} ${join(prefix, path)}`;
        if (!READ_ONLY_POSTS.includes(route)) routes.push(route);
      }
    }
  };
  visit(AppModule);
  return routes;
}

/** The job types the worker handles when email is configured, from its JOB_HANDLERS provider. */
function handledJobTypes(): string[] {
  const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, WorkerModule) ?? []) as {
    provide?: unknown;
    useFactory?: (...args: unknown[]) => Record<string, unknown>;
  }[];
  const factory = providers.find((provider) => provider.provide === JOB_HANDLERS)?.useFactory;
  if (factory === undefined) throw new Error('The worker has no JOB_HANDLERS factory.');
  const config = new AppConfig(parseEnvironment(process.env), CONFIGURED_VALUES);
  if (config.env.email === undefined) throw new Error('SMTP_URL and MAIL_FROM must be set.');
  const logger = new ApiLogger(createJsonLogger({ write: () => undefined }, WORKER_SERVICE));
  return Object.keys(factory(config, testDb().prisma, { ...JOB_RUNNER_DEFAULTS, logger }));
}

const KEYS = Object.keys(PATHS) as PathKey[];

async function revisionTotal(): Promise<{ boards: number; total: number }> {
  const [row] = await testDb().prisma.$queryRaw<{ boards: number; total: bigint }[]>`
    SELECT count(*)::int AS boards, COALESCE(sum(board_revision), 0)::bigint AS total FROM boards`;
  return { boards: row?.boards ?? 0, total: Number(row?.total ?? 0) };
}

describe('the path table', () => {
  it('has one runner per row and one row per runner', () => {
    expect(Object.keys(RUNNERS).sort()).toEqual([...KEYS].sort());
  });

  it('has a row for every non-GET route of the application and every job type the worker handles', () => {
    const named = new Set(Object.values(ROUTES));
    // A row of the restore tool has neither a route nor a job.
    expect([...new Set(writeRoutes())].sort()).toEqual(
      [...named].filter((route) => !route.startsWith('job ') && !route.startsWith('tool ')).sort(),
    );
    expect(
      handledJobTypes()
        .map((type) => `job ${type}`)
        .sort(),
    ).toEqual(
      [...named].filter((route) => route.startsWith('job ') && route !== 'job claim').sort(),
    );
  });

  it.each(KEYS)('%s: its row takes the hierarchy top down (ADR-0002)', (key) => {
    // One fresh ID per request: the order of levels and modes is what the row states. A row that
    // lists a rerun starts its second transaction at the organization again.
    let tracker = new LockOrderTracker();
    for (const lock of PATHS[key].locks) {
      if (lock.level === 'organization') tracker = new LockOrderTracker();
      expect(() => tracker.admit({ ...lock, ids: [uuidv7()] })).not.toThrow();
    }
  });

  it.each(KEYS)(
    '%s: the path locks as its row, under its own label, moves the board revision and notifies as its row says',
    async (key) => {
      const row = PATHS[key];
      sceneBoards.length = 0;
      const prepared = await RUNNERS[key]();
      // A board that must keep its revision, so the check below is never vacuous.
      const { workspaceId, owner } = await ownedWorkspace();
      await insertBoard(fixtureClient(), { workspaceId, createdByUserId: owner.userId });
      const before = await revisionTotal();
      const own = prepared.boardId === undefined ? -1 : await boardRevision(prepared.boardId);
      const kept =
        prepared.boardId === undefined ? sceneBoards : [...sceneBoards, prepared.boardId];
      const keptBefore = await Promise.all(kept.map(boardRevision));
      const events: LockEvent[] = [];
      useTransactionHooks({ beforeLock: (event) => void events.push(event) });
      const published = jest.spyOn(appGet(RealtimePublisher), 'publish');
      const revoked = jest.spyOn(appGet(RealtimeRevocation), 'revoke');
      const [clock] = await testDb().prisma.$queryRaw<{ now: Date }[]>`
        SELECT clock_timestamp() AS now`;
      const started = clock?.now ?? new Date(0);

      await prepared.act();

      const label = 'label' in row ? row.label : key;
      expect(events.map((event) => event.label)).toEqual(events.map(() => label));
      expect(events.map(({ level, table, mode }) => ({ level, table, mode }))).toEqual(row.locks);
      const after = await revisionTotal();
      if (row.advancesBoardRevision) {
        if (prepared.boardId === undefined) throw new Error(`${key} names no board.`);
        expect(await boardRevision(prepared.boardId)).toBe(own + 1);
        expect(after.total).toBe(before.total + 1);
      } else {
        expect(before.boards).toBeGreaterThan(0);
        expect(after.total).toBe(before.total);
        // A path that locks an organization or a workspace keeps a board of that scope as it was.
        const scoped = row.locks.some((lock) => ['organization', 'workspace'].includes(lock.level));
        if (scoped) expect(kept.length).toBeGreaterThan(0);
        expect(await Promise.all(kept.map(boardRevision))).toEqual(keptBefore);
      }
      if (prepared.columnCards !== undefined) {
        const cardLock = events.find((event) => event.level === 'card');
        expect(cardLock?.ids).toHaveLength(prepared.columnCards);
      }
      await expectNotified(row.notifies, started);
      // The scopes the run signals are the row's `invalidates`, and it re-authorizes someone
      // exactly when the row says `revokes` (B9.2, B9.3).
      const scopes = published.mock.calls.flatMap(([signals]) => signals.map(({ scope }) => scope));
      expect([...new Set(scopes)].sort()).toEqual([...row.invalidates].sort());
      expect(revoked).toHaveBeenCalledTimes('revokes' in row ? 1 : 0);
      published.mockRestore();
      revoked.mockRestore();
    },
  );
});

type OutcomeScene = Awaited<ReturnType<typeof outcomeScene>>;

/** A state that one admission code answers, and who sends the command, by default the row's sender. */
interface Refusal {
  readonly prepare?: (scene: OutcomeScene) => Promise<unknown>;
  readonly sender?: (scene: OutcomeScene) => Promise<Actor>;
}

const outsider = (scene: OutcomeScene) =>
  workspaceActorIn(scene.workspaceId, scene.organizationId, 'workspace member');

/** The admission refusals both card rows of the outcome scene list. */
const CARD_WRITE_REFUSALS: Record<string, Refusal> = {
  FORBIDDEN: { sender: outsider },
  WORKSPACE_NOT_ACTIVE: {
    prepare: (scene) =>
      fixtureClient().query(
        `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
        [scene.workspaceId],
      ),
  },
  BOARD_ARCHIVED: {
    prepare: (scene) =>
      fixtureClient().query(
        `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
          WHERE id = $1`,
        [scene.boardId, scene.owner.userId],
      ),
  },
  CARD_BEING_DELETED: {
    prepare: (scene) =>
      insertCardDeletionRequest(fixtureClient(), {
        cardId: scene.cardId,
        status: 'PURGE_AUTHORIZED',
        purgeAuthorizedAt: new Date(),
      }),
  },
};

/**
 * The `checks` column of the rows whose revision rule changed, each code answered by its path on a
 * scene that triggers it. The codes the test knows must be the row's exactly, so a code added to or
 * dropped from a row fails here. A job answers no admission code: its rows hold none.
 */
const ADMISSIONS: Partial<
  Record<
    PathKey,
    {
      readonly send: (scene: OutcomeScene, sender: Actor) => Promise<Response>;
      readonly sender: (scene: OutcomeScene) => Actor;
      readonly refusals: Record<string, Refusal>;
    }
  >
> = {
  'card.conflict.join (outcome)': {
    send: async (scene, sender) =>
      as(sender.token)
        .post(`/cards/${scene.cardId}/cancel`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 3,
          contextRef: await refFor(sender, scene.cardId, 3),
          reason: recordSecret(`Reason ${uuidv7()}`),
        })
        .then((response) => response),
    sender: (scene) => scene.owner,
    refusals: CARD_WRITE_REFUSALS,
  },
  'card.dispute (join, outcome)': {
    send: (scene, sender) =>
      as(sender.token)
        .post(`/cards/${scene.cardId}/disputes`)
        .send({
          operationId: uuidv7(),
          targetChangeId: scene.outcome,
          reason: recordSecret(`Reason ${uuidv7()}`),
          expectedOutcome: recordSecret(`Outcome ${uuidv7()}`),
        })
        .then((response) => response),
    sender: (scene) => scene.reviewer,
    refusals: {
      ...CARD_WRITE_REFUSALS,
      STALE_FINAL: {
        prepare: (scene) =>
          setChangeWindow(fixtureClient(), scene.outcome, {
            disputeClosesAt: new Date(Date.now() - 60_000),
            anchorVerified: true,
          }),
      },
    },
  },
};

describe('the admission codes of the rows whose revision rule changed', () => {
  it.each([
    'job.VERIFY_CHANGE_ANCHOR',
    'job.VERIFY_CHANGE_ANCHOR (summary-visible extension)',
  ] as const)('%s: a job row holds no admission code', (key) => {
    expect(PATHS[key].checks).toEqual([]);
  });

  const cases = Object.entries(ADMISSIONS).flatMap(([key, admission]) =>
    Object.keys(admission.refusals).map((code) => [key as PathKey, code] as const),
  );

  it.each(Object.keys(ADMISSIONS) as PathKey[])(
    '%s: the test knows exactly the codes of its row',
    (key) => {
      expect(Object.keys(ADMISSIONS[key]?.refusals ?? {}).sort()).toEqual(
        [...PATHS[key].checks].sort(),
      );
    },
  );

  it.each(cases)('%s answers %s', async (key, code) => {
    const admission = ADMISSIONS[key];
    const refusal = admission?.refusals[code];
    if (admission === undefined || refusal === undefined) throw new Error(`No ${code} on ${key}.`);
    const scene = await outcomeScene();
    await refusal.prepare?.(scene);
    const sender =
      refusal.sender === undefined ? admission.sender(scene) : await refusal.sender(scene);

    const response = await admission.send(scene, sender);

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect((response.body as { code?: string }).code).toBe(code);
  });
});

/**
 * The notifications written since `started` are those of the row, by event and by the role the
 * recipient holds on the card; the actor is never told, so a role the actor holds is not expected.
 * A path that notifies someone must write at least one, so the comparison is never vacuous.
 */
async function expectNotified(notifies: CardPath['notifies'], started: Date): Promise<void> {
  const written = await testDb().prisma.$queryRaw<
    { event: string; to: string | null; actor: string; assignee: string; reviewer: string | null }[]
  >`
    SELECT n.event_type::text AS event,
           CASE WHEN n.recipient_user_id = ch.actor_user_id
                     AND n.event_type IN ('CONFLICT_WARNING', 'CONFLICT_DETECTED') THEN 'target actor'
                WHEN n.recipient_user_id = c.assignee_user_id THEN 'assignee'
                WHEN n.recipient_user_id = c.reviewer_user_id THEN 'reviewer'
                WHEN EXISTS (
                  SELECT 1 FROM workspace_memberships m JOIN boards b ON b.workspace_id = m.workspace_id
                   WHERE b.id = c.board_id AND m.user_id = n.recipient_user_id
                     AND m.role = 'OWNER' AND m.status = 'ACTIVE') THEN 'workspace owner'
           END AS "to",
           n.actor_user_id AS actor, c.assignee_user_id AS assignee, c.reviewer_user_id AS reviewer
      FROM notifications n JOIN cards c ON c.id = n.card_id
      LEFT JOIN dispute_objections o ON n.dedupe_key = n.event_type::text || ':' || o.id::text
      LEFT JOIN card_changes ch ON ch.id = o.target_change_id
     WHERE n.created_at > ${started}`;
  const first = written[0];
  if (first === undefined) {
    expect(notifies).toEqual([]);
    return;
  }
  const holder = { assignee: first.assignee, reviewer: first.reviewer };
  // The owner and target-actor roles are never the actor by how the query labels them.
  const expected = notifies.filter(
    ({ to }) => !(to === 'assignee' || to === 'reviewer') || holder[to] !== first.actor,
  );
  const label = (event: string, to: string | null) => `${event}:${to ?? 'nobody'}`;
  expect(written.map(({ event, to }) => label(event, to)).sort()).toEqual(
    expected.map(({ event, to }) => label(event, to)).sort(),
  );
}
