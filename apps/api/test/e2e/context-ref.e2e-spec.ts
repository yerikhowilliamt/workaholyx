// The observed context through HTTP on real PostgreSQL (System Design §4.8.2, ADR-0003): the card
// detail, the board summary and the comment page issue a signed `contextRef`; every command that
// carries a version must send it back. It is checked after the caller's authority, refused as
// 400 CONTEXT_INVALID when it is not the caller's token for this card and version, refused as
// 409 CONTEXT_EXPIRED after 15 minutes, and step 3 reads the changes after its change sequence.
import {
  boardSummarySchema,
  cardCommandResultSchema,
  cardDetailSchema,
  commentCommandResultSchema,
  commentItemSchema,
  errorEnvelopeSchema,
  paginatedEnvelopeSchema,
  successEnvelopeSchema,
  uploadAttemptResultSchema,
} from '@workaholyx/contracts';
import type { Response } from 'supertest';
import { parseEnvironment } from '../../src/common/config/config.module';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { signContext } from '../../src/modules/cards/context-ref';
import { cardContextRef, commentContextRef, insertBoard } from '../support/fixtures';
import {
  as,
  expectError,
  expectFields,
  expectNoSecretLogged,
  expectRecorded,
  fixtureClient,
  ownedWorkspace,
  recordSecret,
  setupGovernanceApp,
  uniqueBoardName,
  type WorkspaceActor,
  workspaceActorIn,
} from '../support/governance-app';

jest.setTimeout(60_000);

setupGovernanceApp();

const commandEnvelope = successEnvelopeSchema(cardCommandResultSchema);
const commentEnvelope = successEnvelopeSchema(commentCommandResultSchema);
const detailEnvelope = successEnvelopeSchema(cardDetailSchema);
const summaryEnvelope = successEnvelopeSchema(boardSummarySchema);
const commentPage = paginatedEnvelopeSchema(commentItemSchema);
const uploadEnvelope = successEnvelopeSchema(uploadAttemptResultSchema);

const keyRing = () => parseEnvironment(process.env).emailedTokenKeys;
const db = () => fixtureClient();

interface Setup {
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly boardId: string;
  readonly owner: WorkspaceActor;
  readonly assignee: WorkspaceActor;
  readonly reviewer: WorkspaceActor;
  readonly review: boolean;
}

const makeEligible = (actor: WorkspaceActor) =>
  db().query('UPDATE workspace_memberships SET reviewer_eligible = true WHERE id = $1', [
    actor.workspaceEpisodeId,
  ]);

async function setup(review = true): Promise<Setup> {
  const { organizationId, workspaceId, owner } = await ownedWorkspace();
  await makeEligible(owner);
  if (!review) {
    await db().query('UPDATE workspaces SET review_required = false WHERE id = $1', [workspaceId]);
  }
  const assignee = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  const reviewer = await workspaceActorIn(workspaceId, organizationId, 'workspace member');
  await makeEligible(reviewer);
  const boardId = await insertBoard(db(), {
    workspaceId,
    createdByUserId: owner.userId,
    name: uniqueBoardName(),
  });
  return { organizationId, workspaceId, boardId, owner, assignee, reviewer, review };
}

async function newCard(s: Setup): Promise<string> {
  const response = await as(s.owner.token)
    .post(`/boards/${s.boardId}/cards`)
    .send({
      operationId: uuidv7(),
      title: recordSecret(`Card ${uuidv7()}`),
      assigneeUserId: s.assignee.userId,
      ...(s.review ? { reviewerUserId: s.reviewer.userId } : {}),
    });
  expect(response.status).toBe(200);
  return commandEnvelope.parse(response.body).data.cardId;
}

/** A token the test recorded: no log line may hold it. */
const secret = (token: string): string => recordSecret(token);

interface Claims {
  readonly k: string;
  readonly a: string;
  readonly c: string;
  readonly v: number;
  readonly s: string;
  readonly t: number;
  readonly m?: string;
  readonly n?: number;
}

const claimsOf = (token: string): Claims =>
  JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Claims;

async function lastSequence(cardId: string): Promise<string> {
  const { rows } = await db().query<{ seq: string }>(
    'SELECT max(sequence)::text AS seq FROM card_changes WHERE card_id = $1',
    [cardId],
  );
  return rows[0]?.seq ?? '0';
}

async function cardVersion(cardId: string): Promise<number> {
  const { rows } = await db().query<{ version: string }>(
    'SELECT version::text FROM cards WHERE id = $1',
    [cardId],
  );
  return Number(rows[0]?.version);
}

/** The database's `now()` moved back by `minutes`: a token issued that long ago. */
async function minutesAgo(minutes: number): Promise<Date> {
  const { rows } = await db().query<{ at: Date }>(
    `SELECT clock_timestamp() - make_interval(mins => $1) AS at`,
    [minutes],
  );
  const [row] = rows;
  if (row === undefined) throw new Error('The clock returned no row.');
  return row.at;
}

function expectRefusal(response: Response, code: 'CONTEXT_INVALID' | 'CONTEXT_EXPIRED'): void {
  expectError(response, code, code === 'CONTEXT_INVALID' ? 400 : 409);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body.errors.map((item) => item.field)).toEqual(['body.contextRef']);
}

describe('the reads issue a token', () => {
  it('the card detail issues a card token for its reader: reader, card, version and last change sequence', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    await as(s.owner.token)
      .patch(`/cards/${cardId}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: secret(await cardContextRef(db(), s.owner.userId, cardId)),
        priority: 'HIGH',
      })
      .expect(200);

    for (const reader of [s.owner, s.assignee]) {
      const response = await as(reader.token).get(`/cards/${cardId}`);
      expect(response.status).toBe(200);
      const detail = detailEnvelope.parse(response.body).data;
      const claims = claimsOf(secret(detail.contextRef));
      expect(claims).toMatchObject({
        k: 'CARD',
        a: reader.userId,
        c: cardId,
        v: detail.version,
        s: await lastSequence(cardId),
      });
      expect(detail.version).toBe(1);
      expect(Math.abs(claims.t - Date.now())).toBeLessThan(60_000);
    }
  });

  it('the board summary issues a token per card, each for its own card and version', async () => {
    const s = await setup();
    const first = await newCard(s);
    const second = await newCard(s);
    await as(s.owner.token)
      .patch(`/cards/${second}`)
      .send({
        operationId: uuidv7(),
        expectedVersion: 0,
        contextRef: secret(await cardContextRef(db(), s.owner.userId, second)),
        priority: 'HIGH',
      })
      .expect(200);

    const response = await as(s.assignee.token).get(`/boards/${s.boardId}`);
    expect(response.status).toBe(200);
    const cards = summaryEnvelope.parse(response.body).data.columns.flatMap((c) => c.cards);
    expect(cards.map((card) => card.id).sort()).toEqual([first, second].sort());
    for (const card of cards) {
      expect(claimsOf(secret(card.contextRef))).toMatchObject({
        k: 'CARD',
        a: s.assignee.userId,
        c: card.id,
        v: card.version,
        s: await lastSequence(card.id),
      });
    }
    expect(cards.find((card) => card.id === second)?.version).toBe(1);
    expect(new Set(cards.map((card) => card.contextRef)).size).toBe(2);
  });

  it('the comment page issues a token per comment: reader, comment and its version number', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const comment = async (): Promise<string> => {
      const response = await as(s.assignee.token)
        .post(`/cards/${cardId}/comments`)
        .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
      expect(response.status).toBe(200);
      return commentEnvelope.parse(response.body).data.commentId;
    };
    const first = await comment();
    const second = await comment();
    await as(s.assignee.token)
      .patch(`/comments/${second}`)
      .send({
        operationId: uuidv7(),
        expectedVersionNo: 1,
        contextRef: secret(await commentContextRef(db(), s.assignee.userId, second)),
        body: recordSecret(`Edited ${uuidv7()}`),
      })
      .expect(200);

    const response = await as(s.owner.token).get(`/cards/${cardId}/comments`);
    const items = commentPage.parse(response.body).data;
    expect(items.map((item) => [item.id, item.versionNo])).toEqual([
      [first, 1],
      [second, 2],
    ]);
    for (const item of items) {
      expect(claimsOf(secret(item.contextRef))).toMatchObject({
        k: 'COMMENT',
        a: s.owner.userId,
        c: cardId,
        v: await cardVersion(cardId),
        s: await lastSequence(cardId),
        m: item.id,
        n: item.versionNo,
      });
    }
  });
});

/** One command under test, as a caller sends it with a given `contextRef`. */
interface Target {
  readonly kind: 'CARD' | 'COMMENT';
  readonly actor: WorkspaceActor;
  readonly cardId: string;
  /** The `expectedVersion` (card) or `expectedVersionNo` (comment) the command sends. */
  readonly version: number;
  readonly commentId?: string;
  /** `token` is the session of another caller, when a test sends the command as someone else. */
  readonly send: (contextRef: string, token?: string) => Promise<Response>;
}

const COMMANDS: readonly [
  name: string,
  review: boolean,
  build: (s: Setup, cardId: string, other: string) => Promise<Target>,
][] = [
  ['start', true, (s, cardId) => Promise.resolve(card(s.assignee, cardId, 'start', {}))],
  [
    'submit',
    true,
    (s, cardId) => Promise.resolve(card(s.assignee, cardId, 'submit', { workSummary: 'Done' })),
  ],
  [
    'complete',
    false,
    (s, cardId) => Promise.resolve(card(s.assignee, cardId, 'complete', { workSummary: 'Done' })),
  ],
  [
    'begin-review',
    true,
    (s, cardId) => Promise.resolve(card(s.reviewer, cardId, 'begin-review', {})),
  ],
  [
    'request-revision',
    true,
    (s, cardId) =>
      Promise.resolve(card(s.reviewer, cardId, 'request-revision', { reason: 'Change it' })),
  ],
  ['approve', true, (s, cardId) => Promise.resolve(card(s.reviewer, cardId, 'approve', {}))],
  [
    'cancel',
    true,
    (s, cardId) => Promise.resolve(card(s.owner, cardId, 'cancel', { reason: 'No longer needed' })),
  ],
  [
    'edit-metadata',
    true,
    (s, cardId) =>
      Promise.resolve({
        kind: 'CARD',
        actor: s.owner,
        cardId,
        version: 0,
        send: (contextRef, token) =>
          as(token ?? s.owner.token)
            .patch(`/cards/${cardId}`)
            .send({ operationId: uuidv7(), expectedVersion: 0, contextRef, priority: 'HIGH' }),
      }),
  ],
  [
    'replace-assignment',
    true,
    (s, cardId) =>
      Promise.resolve({
        kind: 'CARD',
        actor: s.owner,
        cardId,
        version: 0,
        send: (contextRef, token) =>
          as(token ?? s.owner.token)
            .post(`/cards/${cardId}/replace-assignment`)
            .send({
              operationId: uuidv7(),
              expectedVersion: 0,
              contextRef,
              role: 'ASSIGNEE',
              newUserId: s.reviewer.userId,
            }),
      }),
  ],
  [
    'attachment finalize',
    true,
    async (s, cardId) => {
      const attemptId = await upload(s.assignee, cardId);
      return {
        kind: 'CARD',
        actor: s.assignee,
        cardId,
        version: 0,
        send: (contextRef, token) =>
          as(token ?? s.assignee.token)
            .post(`/cards/${cardId}/attachments`)
            .send({
              operationId: uuidv7(),
              expectedVersion: 0,
              contextRef,
              uploadAttemptId: attemptId,
            }),
      };
    },
  ],
  [
    'attachment remove',
    true,
    async (s, cardId) => {
      const attemptId = await upload(s.assignee, cardId);
      await as(s.assignee.token)
        .post(`/cards/${cardId}/attachments`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: secret(await cardContextRef(db(), s.assignee.userId, cardId)),
          uploadAttemptId: attemptId,
        })
        .expect(200);
      return {
        kind: 'CARD',
        actor: s.assignee,
        cardId,
        version: 1,
        send: (contextRef, token) =>
          as(token ?? s.assignee.token)
            .post(`/attachments/${attemptId}/remove`)
            .send({ operationId: uuidv7(), expectedVersion: 1, contextRef }),
      };
    },
  ],
  [
    'comment edit',
    true,
    async (s, cardId) => {
      const commentId = await comment(s, cardId);
      return {
        kind: 'COMMENT',
        actor: s.assignee,
        cardId,
        commentId,
        version: 1,
        send: (contextRef, token) =>
          as(token ?? s.assignee.token)
            .patch(`/comments/${commentId}`)
            .send({ operationId: uuidv7(), expectedVersionNo: 1, contextRef, body: 'Edited' }),
      };
    },
  ],
  [
    'comment delete',
    true,
    async (s, cardId) => {
      const commentId = await comment(s, cardId);
      return {
        kind: 'COMMENT',
        actor: s.assignee,
        cardId,
        commentId,
        version: 1,
        send: (contextRef, token) =>
          as(token ?? s.assignee.token)
            .post(`/comments/${commentId}/delete`)
            .send({ operationId: uuidv7(), expectedVersionNo: 1, contextRef }),
      };
    },
  ],
];

function card(actor: WorkspaceActor, cardId: string, command: string, fields: object): Target {
  return {
    kind: 'CARD',
    actor,
    cardId,
    version: 0,
    send: (contextRef, token) =>
      as(token ?? actor.token)
        .post(`/cards/${cardId}/${command}`)
        .send({ operationId: uuidv7(), expectedVersion: 0, contextRef, ...fields }),
  };
}

async function upload(actor: WorkspaceActor, cardId: string): Promise<string> {
  const response = await as(actor.token)
    .post(`/cards/${cardId}/upload-attempts`)
    .query({ filename: recordSecret(`file-${uuidv7()}.txt`) })
    .set('Content-Type', 'application/octet-stream')
    .send(Buffer.from(recordSecret(`Notes ${uuidv7()}`), 'utf8'));
  expect(response.status).toBe(200);
  return uploadEnvelope.parse(response.body).data.uploadAttemptId;
}

async function comment(s: Setup, cardId: string): Promise<string> {
  const response = await as(s.assignee.token)
    .post(`/cards/${cardId}/comments`)
    .send({ operationId: uuidv7(), body: recordSecret(`Comment ${uuidv7()}`) });
  expect(response.status).toBe(200);
  return commentEnvelope.parse(response.body).data.commentId;
}

/** A token signed the way the reads sign one, with the claims a test changes. */
function signed(target: Target, change: Partial<Parameters<typeof signContext>[1]> = {}): string {
  const base = {
    kind: target.kind,
    actorId: target.actor.userId,
    cardId: target.cardId,
    version: target.kind === 'CARD' ? target.version : 0,
    lastChangeSequence: 1n,
    issuedAt: new Date(),
    ...(target.kind === 'COMMENT'
      ? { commentId: target.commentId, commentVersionNo: target.version }
      : {}),
  };
  return secret(
    signContext(keyRing(), { ...base, ...change } as Parameters<typeof signContext>[1]),
  );
}

describe("a command with a context that is not the caller's", () => {
  it.each(COMMANDS)(
    '%s answers 400 CONTEXT_INVALID on body.contextRef for a token of another actor, another card, another version, another kind, a forged one and a malformed one, and stores no change',
    async (_name, review, build) => {
      const s = await setup(review);
      const cardId = await newCard(s);
      const otherCard = await newCard(s);
      const target = await build(s, cardId, otherCard);
      const stranger = target.actor.userId === s.owner.userId ? s.reviewer : s.owner;
      const versionBefore = await cardVersion(cardId);
      const changesBefore = await lastSequence(cardId);
      const kindOther: Partial<Parameters<typeof signContext>[1]> =
        target.kind === 'CARD'
          ? ({ kind: 'COMMENT', commentId: cardId, commentVersionNo: 1 } as const)
          : ({ kind: 'CARD' } as const);
      const good = signed(target);
      const forged = `${good.slice(0, -4)}${good.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;

      const variants: [string, string][] = [
        ['another actor', signed(target, { actorId: stranger.userId })],
        ['another card', signed(target, { cardId: otherCard })],
        [
          'another version',
          signed(
            target,
            target.kind === 'CARD'
              ? { version: target.version + 1 }
              : { commentVersionNo: target.version + 1 },
          ),
        ],
        ['another kind', signed(target, kindOther)],
        ['forged', secret(forged)],
        ['malformed', 'not-a-token'],
      ];
      for (const [, token] of variants) {
        expectRefusal(await target.send(token), 'CONTEXT_INVALID');
      }
      expect(await cardVersion(cardId)).toBe(versionBefore);
      expect(await lastSequence(cardId)).toBe(changesBefore);
    },
  );

  it('a body without a context is refused as a validation error on body.contextRef', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    expectFields(
      await as(s.assignee.token)
        .post(`/cards/${cardId}/start`)
        .send({ operationId: uuidv7(), expectedVersion: 0 }),
      ['body.contextRef'],
    );
  });

  it("is judged after the caller's authority: a caller who may not act keeps their own refusal", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const outsider = await workspaceActorIn(s.workspaceId, s.organizationId, 'none');
    const member = await workspaceActorIn(s.workspaceId, s.organizationId, 'organization member');
    const attempts: [WorkspaceActor, number, string][] = [
      [outsider, 404, 'NOT_FOUND'],
      [member, 404, 'NOT_FOUND'],
      [s.reviewer, 403, 'FORBIDDEN'],
    ];
    for (const [actor, status, code] of attempts) {
      const send = (contextRef: string) =>
        as(actor.token)
          .post(`/cards/${cardId}/start`)
          .send({ operationId: uuidv7(), expectedVersion: 0, contextRef });
      const withForged = await send('forged.token.value');
      const withGood = await send(secret(await cardContextRef(db(), actor.userId, cardId)));
      for (const response of [withForged, withGood]) {
        expect([response.status, errorEnvelopeSchema.parse(response.body).code]).toEqual([
          status,
          code,
        ]);
      }
    }
  });

  it.each(COMMANDS)(
    '%s keeps the refusal of a caller who may not act, with a forged token as with a good one',
    async (_name, review, build) => {
      const s = await setup(review);
      const cardId = await newCard(s);
      const target = await build(s, cardId, cardId);
      const outsider = await workspaceActorIn(s.workspaceId, s.organizationId, 'none');
      const bystander = await workspaceActorIn(s.workspaceId, s.organizationId, 'workspace member');
      for (const caller of [outsider, bystander]) {
        const good =
          target.kind === 'CARD'
            ? await cardContextRef(db(), caller.userId, cardId, { version: target.version })
            : await commentContextRef(db(), caller.userId, target.commentId ?? '');
        const answers: [number, string][] = [];
        for (const token of ['forged.token.value', secret(good)]) {
          const response = await target.send(token, caller.token);
          answers.push([response.status, errorEnvelopeSchema.parse(response.body).code]);
        }
        expect(answers[0]).toEqual(answers[1]);
        expect(answers[0]?.[1]).not.toMatch(/^CONTEXT_/);
      }
    },
  );

  it.each(['attachment finalize', 'attachment remove'])(
    'on a file, the rules of step 1 come before the context: %s on a held assignment, an archived board or a pending workspace answers its own stored refusal, whatever the token',
    async (name) => {
      const s = await setup();
      const cardId = await newCard(s);
      const build = COMMANDS.find(([commandName]) => commandName === name)?.[2];
      if (build === undefined) throw new Error(`No command ${name}.`);
      const target = await build(s, cardId, cardId);
      const tokens = async () => [
        'not-a-token',
        secret(
          await cardContextRef(db(), target.actor.userId, cardId, {
            version: target.version,
            issuedAt: await minutesAgo(16),
          }),
        ),
      ];
      const stored = async (code: string): Promise<number> => {
        const { rows } = await db().query<{ total: string }>(
          `SELECT count(*)::text AS total FROM operation_receipts
            WHERE card_id = $1 AND status = 'REJECTED' AND outcome_code = $2`,
          [cardId, code],
        );
        return Number(rows[0]?.total);
      };

      await db().query('UPDATE workspace_memberships SET reviewer_eligible = false WHERE id = $1', [
        s.reviewer.workspaceEpisodeId,
      ]);
      for (const token of await tokens()) {
        expectError(await target.send(token), 'ASSIGNMENT_ON_HOLD', 409);
      }
      expect(await stored('ASSIGNMENT_ON_HOLD')).toBe(2);

      await db().query(
        `UPDATE boards SET status = 'ARCHIVED', archived_at = now(), archived_by_user_id = $2
          WHERE id = $1`,
        [s.boardId, s.owner.userId],
      );
      for (const token of await tokens()) {
        expectError(await target.send(token), 'BOARD_ARCHIVED', 409);
      }
      expect(await stored('BOARD_ARCHIVED')).toBe(2);
      await db().query(
        `UPDATE workspaces SET status = 'PENDING_ACTIVATION', activated_at = NULL WHERE id = $1`,
        [s.workspaceId],
      );
      for (const token of await tokens()) {
        expectError(await target.send(token), 'WORKSPACE_NOT_ACTIVE', 409);
      }
      expect(await stored('WORKSPACE_NOT_ACTIVE')).toBe(2);
      expect(await stored('CONTEXT_INVALID')).toBe(0);
      expect(await stored('CONTEXT_EXPIRED')).toBe(0);
    },
  );

  it("is stored as the operation's refusal: the same body again answers the same, and one receipt holds it", async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = {
      operationId: uuidv7(),
      expectedVersion: 0,
      contextRef: secret(
        signContext(keyRing(), {
          kind: 'CARD',
          actorId: s.owner.userId,
          cardId,
          version: 0,
          lastChangeSequence: 1n,
          issuedAt: new Date(),
        }),
      ),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expectRefusal(
        await as(s.assignee.token).post(`/cards/${cardId}/start`).send(body),
        'CONTEXT_INVALID',
      );
    }
    const { rows } = await db().query<{ status: string; code: string }>(
      'SELECT status::text AS status, outcome_code AS code FROM operation_receipts WHERE id = $1',
      [body.operationId],
    );
    expect(rows).toEqual([{ status: 'REJECTED', code: 'CONTEXT_INVALID' }]);
  });
});

describe('an expired context is stored as a refusal', () => {
  it('the same body again answers the same 409, and one REJECTED receipt holds the code and the field', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const body = {
      operationId: uuidv7(),
      expectedVersion: 0,
      contextRef: secret(
        await cardContextRef(db(), s.assignee.userId, cardId, { issuedAt: await minutesAgo(16) }),
      ),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expectRefusal(
        await as(s.assignee.token).post(`/cards/${cardId}/start`).send(body),
        'CONTEXT_EXPIRED',
      );
    }
    const { rows } = await db().query<{ status: string; code: string; ref: unknown }>(
      `SELECT status::text AS status, outcome_code AS code, result_ref AS ref
         FROM operation_receipts WHERE id = $1`,
      [body.operationId],
    );
    expect(rows).toEqual([
      { status: 'REJECTED', code: 'CONTEXT_EXPIRED', ref: { field: 'body.contextRef' } },
    ]);
    expect(await cardVersion(cardId)).toBe(0);
  });
});

describe('the life of a context', () => {
  it('a card token of 14 minutes applies the command and one of 16 minutes answers 409 CONTEXT_EXPIRED', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const send = async (issuedAt: Date) =>
      as(s.assignee.token)
        .post(`/cards/${cardId}/start`)
        .send({
          operationId: uuidv7(),
          expectedVersion: 0,
          contextRef: secret(await cardContextRef(db(), s.assignee.userId, cardId, { issuedAt })),
        });

    expectRefusal(await send(await minutesAgo(16)), 'CONTEXT_EXPIRED');
    expect(await cardVersion(cardId)).toBe(0);
    expect((await send(await minutesAgo(14))).status).toBe(200);
    expect(await cardVersion(cardId)).toBe(1);
  });

  it('a comment token of 16 minutes answers 409 CONTEXT_EXPIRED and one of 14 minutes applies the edit', async () => {
    const s = await setup();
    const cardId = await newCard(s);
    const commentId = await comment(s, cardId);
    const edit = async (issuedAt: Date) =>
      as(s.assignee.token)
        .patch(`/comments/${commentId}`)
        .send({
          operationId: uuidv7(),
          expectedVersionNo: 1,
          contextRef: secret(
            await commentContextRef(db(), s.assignee.userId, commentId, { issuedAt }),
          ),
          body: recordSecret(`Edited ${uuidv7()}`),
        });

    expectRefusal(await edit(await minutesAgo(16)), 'CONTEXT_EXPIRED');
    expect((await edit(await minutesAgo(14))).status).toBe(200);
  });
});

describe("step 3 reads the changes after the token's change sequence", () => {
  /** The owner's title edit then priority edit, so a card at version 2 has changes at 2 and 3. */
  async function editedTwice(s: Setup): Promise<{ cardId: string; createdSequence: string }> {
    const cardId = await newCard(s);
    const createdSequence = await lastSequence(cardId);
    for (const [version, fields] of [
      [0, { title: recordSecret(`Title ${uuidv7()}`) }],
      [1, { priority: 'HIGH' }],
    ] as const) {
      const response = await as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send({
          operationId: uuidv7(),
          expectedVersion: version,
          contextRef: secret(await cardContextRef(db(), s.owner.userId, cardId, { version })),
          ...fields,
        });
      expect(response.status).toBe(200);
    }
    return { cardId, createdSequence };
  }

  it('applies a stale command whose element no later change wrote, and records one that overlaps (§4.8.2 step 4)', async () => {
    const s = await setup();
    const { cardId } = await editedTwice(s);
    const send = async (version: number, fields: object) =>
      as(s.owner.token)
        .patch(`/cards/${cardId}`)
        .send({
          operationId: uuidv7(),
          expectedVersion: version,
          contextRef: secret(await cardContextRef(db(), s.owner.userId, cardId, { version })),
          ...fields,
        });

    // From version 1 the later change is the priority edit: a title edit is disjoint from it.
    expect((await send(1, { title: recordSecret(`Title ${uuidv7()}`) })).status).toBe(200);
    // From version 2 the later change is that title edit: another title edit overlaps it.
    expectRecorded(await send(2, { title: recordSecret(`Title ${uuidv7()}`) }));
  });

  it("counts the changes after the token's sequence, not after its version", async () => {
    const s = await setup();
    const { cardId, createdSequence } = await editedTwice(s);
    const body = (sequence: string) => ({
      operationId: uuidv7(),
      expectedVersion: 1,
      contextRef: secret(
        signContext(keyRing(), {
          kind: 'CARD',
          actorId: s.owner.userId,
          cardId,
          version: 1,
          lastChangeSequence: BigInt(sequence),
          issuedAt: new Date(),
        }),
      ),
      title: recordSecret(`Title ${uuidv7()}`),
    });

    // Version 1 with its own sequence: only the priority edit is later, which is disjoint. This
    // runs first: the conflict below opens a case, and an open case freezes the card.
    const honest = await cardContextRef(db(), s.owner.userId, cardId, { version: 1 });
    expect(claimsOf(honest).s).not.toBe(createdSequence);
    expect(
      (
        await as(s.owner.token)
          .patch(`/cards/${cardId}`)
          .send(body(claimsOf(honest).s))
      ).status,
    ).toBe(200);
    // Version 1 with the sequence before the title edit: the title edit is a later change too,
    // so the command conflicts with it and is recorded.
    expectRecorded(await as(s.owner.token).patch(`/cards/${cardId}`).send(body(createdSequence)));
  });
});

describe('logs', () => {
  it('no log line of any command above holds a token', () => {
    expectNoSecretLogged();
  });
});
