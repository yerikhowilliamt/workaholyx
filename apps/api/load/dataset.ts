// The V-13 dataset (System Design §9.2): one organization with one workspace that requires review,
// one board, 15 users, 50 cards, comments and files, built through the API only, from a fixed seed.
// The same seed gives the same plan and the same plan hash; building it twice and reading it back
// gives the same shape hash, which is how a run proves it measured the same dataset.
//
//   pnpm --filter @workaholyx/api run load dataset --label a        # builds the dataset, writes its state
//   pnpm --filter @workaholyx/api run load run --label a            # drives it (driver.ts)
//
// Everything here is local tooling for the stack of deploy/compose.load.yml (see docs/guide.md).
// Accounts use fake addresses and one fake password, and no text of a real user is involved: titles,
// comments and file contents are generated from word lists.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messagesTo } from '../test/support/mailpit.ts';

export const DEFAULT_SEED = 20261221;
export const USER_COUNT = 15;
export const CARD_COUNT = 50;
export const PASSWORD = 'load-test-password-0001';
const SESSION_COOKIE = '__Host-workaholyx-session';
/** The origin the API's origin check accepts: the stack's SITE_ADDRESS is localhost. */
export const ORIGIN = 'https://localhost';
const VERIFICATION_SUBJECT = 'Verify your email address for Workaholyx';

/** A small deterministic generator (mulberry32): the same seed gives the same sequence. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}

/** A UUIDv7 in lowercase canonical form, as every command's `operationId` must be. */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type CardStatus = 'TO_DO' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'IN_REVIEW';
export type CardPriority = 'HIGH' | 'NORMAL' | 'LOW';

export interface PlannedUser {
  readonly index: number;
  readonly name: string;
  /** A Workspace Owner: the only role that creates, edits, moves and cancels cards. */
  readonly owner: boolean;
  /** Granted reviewer eligibility; the only holders of a card's reviewer role. */
  readonly reviewer: boolean;
}

export interface PlannedFile {
  readonly name: string;
  readonly bytes: number;
}

export interface PlannedCard {
  readonly index: number;
  readonly title: string;
  readonly priority: CardPriority;
  readonly dueInDays: number | null;
  readonly assignee: number;
  readonly reviewer: number;
  /** The status the build brings the card to (at most In Review). */
  readonly status: CardStatus;
  readonly comments: number;
  readonly files: readonly PlannedFile[];
}

export interface Plan {
  readonly seed: number;
  readonly users: readonly PlannedUser[];
  readonly cards: readonly PlannedCard[];
  /** SHA-256 of the plan: equal exactly when the seed (and this code) is equal. */
  readonly hash: string;
}

const WORDS = [
  'alpha',
  'bravo',
  'cobalt',
  'delta',
  'ember',
  'fjord',
  'garnet',
  'harbor',
  'ion',
  'juniper',
  'kernel',
  'lumen',
  'meadow',
  'nickel',
  'onyx',
  'prairie',
  'quartz',
  'ripple',
  'sprocket',
  'tundra',
] as const;

const STATUSES: readonly [number, CardStatus][] = [
  [0.4, 'TO_DO'],
  [0.7, 'IN_PROGRESS'],
  [0.85, 'AWAITING_REVIEW'],
  [1, 'IN_REVIEW'],
];

/** Five owners (0 to 4), five more reviewers (5 to 9) and five plain members (10 to 14). */
export function buildPlan(seed: number = DEFAULT_SEED): Plan {
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const users = Array.from({ length: USER_COUNT }, (_, index): PlannedUser => ({
    index,
    name: `Load User ${String(index).padStart(2, '0')}`,
    owner: index < 5,
    reviewer: index >= 5 && index < 10,
  }));
  const reviewers = users.filter((user) => user.reviewer).map((user) => user.index);
  const assignees = shuffled(
    Array.from({ length: CARD_COUNT }, (_, k) => k % USER_COUNT),
    random,
  );
  const fileCards = new Set(shuffled([...Array(CARD_COUNT).keys()], random).slice(0, 12));
  const cards = assignees.map((assignee, index): PlannedCard => {
    const roll = random();
    const status = STATUSES.find(([limit]) => roll < limit)?.[1] ?? 'IN_REVIEW';
    const title = `Load card ${String(index).padStart(2, '0')} ${pick(WORDS)}-${pick(WORDS)}`;
    const priority = pick<CardPriority>(['HIGH', 'NORMAL', 'LOW']);
    const dueInDays = random() < 0.5 ? null : 1 + Math.floor(random() * 60);
    const reviewer = pick(reviewers.filter((candidate) => candidate !== assignee));
    const comments = 1 + Math.floor(random() * 3);
    const files = fileCards.has(index)
      ? [
          {
            name: `load-file-${String(index).padStart(2, '0')}.txt`,
            bytes: 16_384 + Math.floor(random() * 240) * 1024,
          },
        ]
      : [];
    return { index, title, priority, dueInDays, assignee, reviewer, status, comments, files };
  });
  const hash = createHash('sha256').update(JSON.stringify({ seed, users, cards })).digest('hex');
  return { seed, users, cards, hash };
}

/** The plan's cards as a read-back of the built board must show them. */
export function expectedShape(plan: Plan): string {
  return shapeHash(
    plan.cards.map((card) => ({
      index: card.index,
      status: card.status,
      assignee: card.assignee,
      reviewer: card.reviewer,
      priority: card.priority,
      due: card.dueInDays !== null,
      comments: card.comments,
      files: card.files.length,
    })),
  );
}

export function shapeHash(rows: readonly object[]): string {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export interface ApiAnswer {
  readonly status: number;
  /** The envelope's `code`: `OK`, `DISPUTE_RECORDED` or an error code. */
  readonly code: string;
  readonly data: unknown;
  readonly bytes: number;
}

/**
 * An HTTP client of one simulated user: its session cookie, the Origin the API checks and the
 * simulated client address that deploy/Caddyfile.load turns into X-Forwarded-For, so each user
 * counts against its own per-address limits as it would in production.
 */
export class Api {
  readonly baseUrl: string;
  readonly address: string;
  #cookie = '';

  constructor(baseUrl: string, address: string) {
    this.baseUrl = baseUrl;
    this.address = address;
  }

  /** The headers a socket handshake needs to be this user. */
  get headers(): Record<string, string> {
    return { Origin: ORIGIN, 'X-Load-Client': this.address, Cookie: this.#cookie };
  }

  async raw(
    method: string,
    path: string,
    init: { body?: Uint8Array | string; type?: string } = {},
  ) {
    const headers: Record<string, string> = {
      Origin: ORIGIN,
      'X-Load-Client': this.address,
    };
    if (this.#cookie !== '') headers.Cookie = this.#cookie;
    if (init.type !== undefined) headers['Content-Type'] = init.type;
    const response = await fetch(`${this.baseUrl}${path}`, { method, headers, body: init.body });
    for (const line of response.headers.getSetCookie()) {
      if (line.startsWith(`${SESSION_COOKIE}=`)) this.#cookie = line.split(';')[0] ?? '';
    }
    return response;
  }

  /** A JSON call; the answer holds the status, the envelope's code and its data, never text. */
  async call(method: string, path: string, body?: object): Promise<ApiAnswer> {
    const response = await this.raw(
      method,
      path,
      body === undefined ? {} : { body: JSON.stringify(body), type: 'application/json' },
    );
    const text = await response.text();
    const envelope = (text === '' ? {} : JSON.parse(text)) as { code?: string; data?: unknown };
    return {
      status: response.status,
      code: envelope.code ?? '',
      data: envelope.data,
      bytes: text.length,
    };
  }

  /** Like `call`, but any other status than `expected` throws a message with IDs and codes only. */
  async expect(expected: number, method: string, path: string, body?: object): Promise<unknown> {
    const answer = await this.call(method, path, body);
    if (answer.status !== expected) {
      throw new Error(
        `${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} answered ${String(answer.status)} ${answer.code}, expected ${String(expected)}`,
      );
    }
    return answer.data;
  }

  async login(email: string): Promise<void> {
    this.#cookie = '';
    await this.expect(200, 'POST', '/auth/login', { email, password: PASSWORD });
  }
}

/** The value of a lookup the build knows succeeds; a miss is a bug in the build, not input. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('The build lost track of one of its own objects');
  return value;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The `#token=` of the newest email to `email` that is not a verification email (or is one). */
async function emailedToken(email: string, verification: boolean): Promise<string> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const messages = await messagesTo(email);
    for (const message of messages.reverse()) {
      if ((message.subject === VERIFICATION_SUBJECT) !== verification) continue;
      const token = /#token=([A-Za-z0-9_-]{43})/.exec(message.text)?.[1];
      if (token !== undefined) return token;
    }
    await sleep(500);
  }
  throw new Error(`No ${verification ? 'verification' : 'invitation'} email arrived`);
}

export interface BuiltUser {
  readonly index: number;
  readonly email: string;
  readonly userId: string;
  readonly membershipId: string;
  readonly address: string;
}

export interface BuiltCard {
  readonly index: number;
  readonly id: string;
  readonly assignee: number;
  readonly reviewer: number;
}

/** What `load dataset` writes and `load run` reads. */
export interface DatasetState {
  readonly label: string;
  readonly seed: number;
  readonly planHash: string;
  readonly baseUrl: string;
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly users: readonly BuiltUser[];
  readonly cards: readonly BuiltCard[];
}

export const stateDirectory = (): string =>
  process.env.LOAD_STATE_DIR ?? join(tmpdir(), 'workaholyx-load');
const statePath = (label: string): string => join(stateDirectory(), `${label}.json`);

export async function loadState(label: string): Promise<DatasetState> {
  return JSON.parse(await readFile(statePath(label), 'utf8')) as DatasetState;
}

export const userAddress = (index: number): string => `198.18.0.${String(index + 1)}`;
const SETUP_ADDRESS = '198.18.0.200';

interface CardRead {
  readonly id: string;
  readonly status: string;
  readonly version: number;
  readonly contextRef: string;
  readonly attachments: readonly unknown[];
}

/** Commands by the card's assignee or reviewer, each from a fresh read of the card. */
export async function cardCommand(
  api: Api,
  cardId: string,
  command: 'start' | 'submit' | 'begin-review' | 'request-revision',
): Promise<unknown> {
  const card = (await api.expect(200, 'GET', `/cards/${cardId}`)) as CardRead;
  return api.expect(200, 'POST', `/cards/${cardId}/${command}`, {
    operationId: uuidv7(),
    expectedVersion: card.version,
    contextRef: card.contextRef,
    ...(command === 'submit' ? { workSummary: 'Load summary' } : {}),
    ...(command === 'request-revision' ? { reason: 'Load revision' } : {}),
  });
}

/** The text of a file: generated lines, so the server detects `text/plain` from the bytes. */
export function fileBytes(name: string, size: number): Buffer {
  const line = `load file ${name} line\n`;
  return Buffer.from(line.repeat(Math.ceil(size / line.length)).slice(0, size), 'utf8');
}

/** Uploads `bytes` to the card as `name` and finalizes it, as the caller. */
export async function uploadFile(
  api: Api,
  cardId: string,
  name: string,
  bytes: Buffer,
): Promise<void> {
  const response = await api.raw(
    'POST',
    `/cards/${cardId}/upload-attempts?filename=${encodeURIComponent(name)}`,
    { body: new Uint8Array(bytes), type: 'application/octet-stream' },
  );
  const attempt = (await response.json()) as { data?: { uploadAttemptId?: string } };
  if (response.status !== 200 || attempt.data?.uploadAttemptId === undefined) {
    throw new Error(`The upload attempt answered ${String(response.status)}`);
  }
  const card = (await api.expect(200, 'GET', `/cards/${cardId}`)) as CardRead;
  await api.expect(200, 'POST', `/cards/${cardId}/attachments`, {
    operationId: uuidv7(),
    expectedVersion: card.version,
    contextRef: card.contextRef,
    uploadAttemptId: attempt.data.uploadAttemptId,
  });
}

interface Summary {
  readonly columns: readonly {
    readonly cards: readonly {
      readonly id: string;
      readonly title: string;
      readonly status: string;
      readonly priority: string;
      readonly dueAt: string | null;
      readonly assignee: { readonly id: string };
      readonly reviewer: { readonly id: string } | null;
    }[];
  }[];
}

/** Builds the dataset of `plan` through the API and writes its state file. */
export async function buildDataset(options: {
  baseUrl: string;
  label: string;
  plan: Plan;
  log: (line: string) => void;
}): Promise<DatasetState> {
  const { baseUrl, label, plan, log } = options;
  process.env.MAILPIT_UI_PORT ??= '18025';
  const emailOf = (index: number): string => `load-${label}-${String(index)}@load.test`;
  const setupEmail = `load-${label}-setup@load.test`;

  log(`registering ${String(USER_COUNT + 1)} accounts`);
  const setup = new Api(baseUrl, SETUP_ADDRESS);
  const apis = plan.users.map((user) => new Api(baseUrl, userAddress(user.index)));
  const userIds: string[] = [];
  for (const [api, email, name] of [
    [setup, setupEmail, 'Load Setup'] as const,
    ...plan.users.map((user, index) => [must(apis[index]), emailOf(index), user.name] as const),
  ]) {
    const created = (await api.expect(201, 'POST', '/auth/register', {
      name,
      email,
      password: PASSWORD,
    })) as { id: string };
    if (api !== setup) userIds.push(created.id);
    const token = await emailedToken(email, true);
    await api.expect(204, 'POST', '/auth/email-verification/confirm', { token });
    await api.login(email);
  }

  log('creating the organization and the workspace');
  const organization = (await setup.expect(201, 'POST', '/organizations', {
    name: `Load Organization ${label}`,
  })) as { id: string };
  const workspace = (await setup.expect(
    201,
    'POST',
    `/organizations/${organization.id}/workspaces`,
    { name: `Load Workspace ${label}` },
  )) as { id: string };

  log('inviting the 15 users (the first owner activates the workspace)');
  for (const user of plan.users) {
    const email = emailOf(user.index);
    await setup.expect(201, 'POST', `/workspaces/${workspace.id}/invitations`, {
      email,
      role: user.owner ? 'OWNER' : 'MEMBER',
    });
    const token = await emailedToken(email, false);
    await must(apis[user.index]).expect(200, 'POST', '/invitations/accept', { token });
  }

  const first = must(apis[0]);
  const members = (await first.expect(
    200,
    'GET',
    `/workspaces/${workspace.id}/members?limit=100`,
  )) as { id: string; userId: string }[];
  const membershipOf = new Map(members.map((member) => [member.userId, member.id]));
  for (const user of plan.users.filter((candidate) => candidate.reviewer)) {
    const membershipId = must(membershipOf.get(must(userIds[user.index])));
    await first.expect(
      200,
      'POST',
      `/workspaces/${workspace.id}/members/${membershipId}/grant-reviewer`,
    );
  }
  await first.expect(200, 'PATCH', `/workspaces/${workspace.id}`, { reviewRequired: true });
  const board = (await first.expect(201, 'POST', `/workspaces/${workspace.id}/boards`, {
    name: `Load Board ${label}`,
  })) as { id: string };

  log(`creating ${String(CARD_COUNT)} cards with their comments, files and statuses`);
  const cards: BuiltCard[] = [];
  const now = Date.now();
  for (const planned of plan.cards) {
    const created = (await first.expect(200, 'POST', `/boards/${board.id}/cards`, {
      operationId: uuidv7(),
      title: planned.title,
      assigneeUserId: userIds[planned.assignee],
      reviewerUserId: userIds[planned.reviewer],
      priority: planned.priority,
      ...(planned.dueInDays === null
        ? {}
        : { dueAt: new Date(now + planned.dueInDays * 86_400_000).toISOString() }),
    })) as { cardId: string };
    const assignee = must(apis[planned.assignee]);
    for (let n = 0; n < planned.comments; n += 1) {
      await assignee.expect(200, 'POST', `/cards/${created.cardId}/comments`, {
        operationId: uuidv7(),
        body: `Load comment ${String(planned.index)}.${String(n)}`,
      });
    }
    for (const file of planned.files) {
      await uploadFile(assignee, created.cardId, file.name, fileBytes(file.name, file.bytes));
    }
    const reviewer = must(apis[planned.reviewer]);
    if (planned.status !== 'TO_DO') await cardCommand(assignee, created.cardId, 'start');
    if (planned.status === 'AWAITING_REVIEW' || planned.status === 'IN_REVIEW') {
      await cardCommand(assignee, created.cardId, 'submit');
    }
    if (planned.status === 'IN_REVIEW') await cardCommand(reviewer, created.cardId, 'begin-review');
    cards.push({
      index: planned.index,
      id: created.cardId,
      assignee: planned.assignee,
      reviewer: planned.reviewer,
    });
  }

  const state: DatasetState = {
    label,
    seed: plan.seed,
    planHash: plan.hash,
    baseUrl,
    organizationId: organization.id,
    workspaceId: workspace.id,
    boardId: board.id,
    users: plan.users.map((user) => ({
      index: user.index,
      email: emailOf(user.index),
      userId: must(userIds[user.index]),
      membershipId: must(membershipOf.get(must(userIds[user.index]))),
      address: userAddress(user.index),
    })),
    cards,
  };
  await mkdir(stateDirectory(), { recursive: true });
  await writeFile(statePath(label), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

/** Reads the built board back through the API and hashes its shape (no server IDs in it). */
export async function readBackShape(state: DatasetState): Promise<string> {
  const api = new Api(state.baseUrl, userAddress(0));
  await api.login(state.users[0]?.email ?? '');
  const summary = (await api.expect(200, 'GET', `/boards/${state.boardId}`)) as Summary;
  const userIndex = new Map(state.users.map((user) => [user.userId, user.index]));
  const rows = [];
  for (const card of summary.columns.flatMap((column) => column.cards)) {
    const index = Number(/^Load card (\d+) /.exec(card.title)?.[1]);
    const [comments, detail] = await Promise.all([
      api.expect(200, 'GET', `/cards/${card.id}/comments?limit=100`),
      api.expect(200, 'GET', `/cards/${card.id}`),
    ]);
    rows.push({
      index,
      status: card.status,
      assignee: userIndex.get(card.assignee.id),
      reviewer: card.reviewer === null ? null : userIndex.get(card.reviewer.id),
      priority: card.priority,
      due: card.dueAt !== null,
      comments: (comments as unknown[]).length,
      files: (detail as CardRead).attachments.length,
    });
  }
  rows.sort((a, b) => a.index - b.index);
  return shapeHash(rows);
}
