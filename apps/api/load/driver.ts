// The V-13 load driver (System Design §9.2): 15 simulated users on one board, each with its own
// session, its own client address and one Socket.IO connection, doing the fixed mix below while
// every user also refetches the board summary on each board signal, as a client would. It measures
// from the command's answer to the observers' refetches (measure.ts) and prints the report.
//
//   pnpm --filter @workaholyx/api run load dataset --label a
//   pnpm --filter @workaholyx/api run load run --label a --users 3 --duration 120 --warmup 0      # dry run
//   pnpm --filter @workaholyx/api run load run --label a --duration 900 --warmup 120             # the V-13 run
//   ... --drop-observer 1    closes that user's socket on purpose: the other users' changes then count as
//                            never observed by it (the report marks it as dropped on purpose)
//   ... --transport polling  long-polling instead of WebSocket (the two-process experiment)
//
// It refuses any target that is not on this machine: V-13 never runs against a deployed host.
import { execFile } from 'node:child_process';
import { cpus, loadavg, platform, arch, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { type Socket, io } from 'socket.io-client';
import {
  Api,
  DEFAULT_SEED,
  type DatasetState,
  buildDataset,
  buildPlan,
  expectedShape,
  fileBytes,
  loadState,
  mulberry32,
  readBackShape,
  uuidv7,
} from './dataset.ts';
import {
  type ContainerStat,
  type ConnectionRow,
  Concurrency,
  Recorder,
  observerRows,
  parseDockerStats,
  parsePgActivity,
  percentile,
  summarizeContainers,
  summarizeDb,
} from './measure.ts';

const run = promisify(execFile);

/**
 * The fixed mix (System Design §9.2, V-13), per user and per minute unless it says an hour. Every command is
 * preceded by a read of the card it acts on, and each board signal causes one board refetch per
 * user; neither is scheduled. Only owners edit and move (a card's metadata and order are the
 * owners' to change); every user takes its workflow steps, comments, reads, uploads and downloads.
 */
export const RATES = Object.freeze({
  workflowPerMinute: 1,
  commentPerMinute: 1,
  /** One read is a card and its comment page. */
  readPerMinute: 2,
  uploadPerHour: 12,
  downloadPerHour: 30,
  ownerEditPerMinute: 3,
  ownerMovePerMinute: 2,
});

/**
 * The API's database pool size: the pg driver's default, because PrismaService passes no `max`.
 * shortcut: copied here, not read from the API; update it if the API ever sets a pool size.
 */
const API_POOL_MAX = 10;

/** Requests per hour that count against the card write limit, the upload limit and the download limit. */
export function hourlyBudget(rates: typeof RATES, owner: boolean) {
  const writes =
    (rates.workflowPerMinute +
      rates.commentPerMinute +
      (owner ? rates.ownerEditPerMinute + rates.ownerMovePerMinute : 0)) *
    60;
  // The finalization of an upload is a card command too.
  return {
    cardWrite: writes + rates.uploadPerHour,
    upload: rates.uploadPerHour,
    download: rates.downloadPerHour,
  };
}

/** V-13 runs on this machine only: a deployed host is an approval item. */
export function assertLoopback(baseUrl: string): void {
  const host = URL.parse(baseUrl)?.hostname ?? '';
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
    throw new Error('The target must be on this machine (127.0.0.1, localhost or [::1]).');
  }
}

export type Transport = 'websocket' | 'polling';

/**
 * The Socket.IO options of each transport. `polling` keeps every observer on HTTP long-polling (no
 * upgrade), the transport whose sessions live in one API process; `withCredentials` turns on the
 * client's cookie jar, so each poll returns the cookie a sticky proxy set on the handshake. The jar
 * then replaces the session cookie on the later polls, which is harmless: the session is checked on
 * the handshake request, and the periodic check reads that request.
 */
export const TRANSPORT_OPTIONS = {
  websocket: { transports: ['websocket'], withCredentials: false },
  polling: { transports: ['polling'], withCredentials: true },
} as const satisfies Record<Transport, { transports: [Transport]; withCredentials: boolean }>;

export function parseTransport(name: string): Transport {
  if (name === 'websocket' || name === 'polling') return name;
  throw new Error('--transport must be websocket or polling');
}

interface SummaryCard {
  readonly id: string;
  readonly status: string;
  readonly priority: string;
  readonly version: number;
  readonly assignee: { readonly id: string };
  readonly reviewer: { readonly id: string } | null;
  readonly heldRoles: readonly string[];
  readonly openCase: unknown;
  readonly deletion: unknown;
}

interface Snapshot {
  readonly revision: number;
  readonly cards: readonly SummaryCard[];
  readonly columns: readonly { readonly status: string; readonly ids: readonly string[] }[];
}

interface Participant {
  readonly index: number;
  readonly userId: string;
  readonly owner: boolean;
  readonly reviewer: boolean;
  readonly api: Api;
  socket: Socket | null;
  snapshot: Snapshot | null;
  refetching: boolean;
  dirty: boolean;
  observing: boolean;
  /** What happened to this observer's socket and board reads: the cause of a never-observed change. */
  disconnects: { afterSeconds: number; reason: string }[];
  revoked: number;
  refetchErrors: number;
  dropped: boolean;
}

interface Counter {
  ok: number;
  skipped: number;
  refused: Record<string, number>;
  errors: number;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function parseSummary(data: unknown): Snapshot {
  const summary = data as {
    board: { boardRevision: number };
    columns: { status: string; cards: SummaryCard[] }[];
  };
  return {
    revision: summary.board.boardRevision,
    cards: summary.columns.flatMap((column) => column.cards),
    columns: summary.columns.map((column) => ({
      status: column.status,
      ids: column.cards.map((card) => card.id),
    })),
  };
}

interface RunOptions {
  readonly users: number;
  readonly durationSeconds: number;
  readonly warmupSeconds: number;
  readonly graceSeconds: number;
  readonly dropObserver: number | null;
  readonly project: string;
  readonly transport: Transport;
}

async function dockerLines(args: readonly string[]): Promise<string> {
  try {
    return (await run('docker', args, { maxBuffer: 8 * 1024 * 1024 })).stdout;
  } catch {
    return '';
  }
}

export async function runLoad(state: DatasetState, options: RunOptions) {
  assertLoopback(state.baseUrl);
  const random = mulberry32(state.seed ^ 0x9e3779b9);
  const pick = <T>(items: readonly T[]): T | undefined =>
    items[Math.floor(random() * items.length)];
  const planOwners = new Set([0, 1, 2, 3, 4]);
  const planReviewers = new Set([5, 6, 7, 8, 9]);

  const participants: Participant[] = state.users.slice(0, options.users).map((user) => ({
    index: user.index,
    userId: user.userId,
    owner: planOwners.has(user.index),
    reviewer: planReviewers.has(user.index),
    api: new Api(state.baseUrl, user.address),
    socket: null,
    snapshot: null,
    refetching: false,
    dirty: false,
    observing: true,
    disconnects: [],
    revoked: 0,
    refetchErrors: 0,
    dropped: false,
  }));
  const driverStarted = performance.now();
  const secondsSinceStart = (): number => Math.round((performance.now() - driverStarted) / 1000);
  let finishing = false;
  const concurrency = new Concurrency();
  const recorder = new Recorder(participants.map((p) => p.index));
  const counters = new Map<string, Counter>();
  const counter = (kind: string): Counter => {
    let found = counters.get(kind);
    if (found === undefined) {
      found = { ok: 0, skipped: 0, refused: {}, errors: 0 };
      counters.set(kind, found);
    }
    return found;
  };
  const summaryReadMs: number[] = [];
  const commandMs: number[] = [];
  let measuring = false;
  let issuing = true;

  const cardLocks = new Map<string, Promise<void>>();
  const withCard = async (cardId: string, work: () => Promise<void>): Promise<void> => {
    const previous = cardLocks.get(cardId) ?? Promise.resolve();
    const next = previous.then(work, work);
    cardLocks.set(
      cardId,
      next.catch(() => undefined),
    );
    await next;
  };

  const attachments = new Map<string, string[]>();
  const fileCount = new Map<string, number>();
  const rememberFiles = (cardId: string, detail: { attachments?: { id: string }[] }): void => {
    const ids = (detail.attachments ?? []).map((file) => file.id);
    attachments.set(cardId, ids);
    fileCount.set(cardId, ids.length);
  };

  /**
   * Reads the board summary. Only a refetch caused by a signal (or the first read) is an observation
   * of a delivery: a read an owner makes for a move would show a change whose signal never arrived.
   */
  async function refresh(p: Participant, observe = true): Promise<Snapshot | null> {
    const started = performance.now();
    const answer = await p.api.call('GET', `/boards/${state.boardId}`);
    if (answer.status !== 200) {
      counter('summary').errors += 1;
      p.refetchErrors += 1;
      return null;
    }
    const snapshot = parseSummary(answer.data);
    const at = performance.now();
    summaryReadMs.push(at - started);
    p.snapshot = snapshot;
    if (p.observing && observe) {
      recorder.recordObservation({
        observer: p.index,
        at,
        boardRevision: snapshot.revision,
        versions: new Map(snapshot.cards.map((card) => [card.id, card.version])),
      });
    }
    return snapshot;
  }

  function scheduleRefetch(p: Participant): void {
    if (!p.observing) return;
    if (p.refetching) {
      p.dirty = true;
      return;
    }
    p.refetching = true;
    void (async () => {
      try {
        const dirty = (): boolean => p.dirty;
        do {
          p.dirty = false;
          await refresh(p);
        } while (dirty() && p.observing);
      } catch {
        counter('summary').errors += 1;
        p.refetchErrors += 1;
      } finally {
        p.refetching = false;
      }
    })();
  }

  async function connect(p: Participant): Promise<void> {
    const socket = io(state.baseUrl, {
      path: '/socket.io/',
      transports: [...TRANSPORT_OPTIONS[options.transport].transports],
      withCredentials: TRANSPORT_OPTIONS[options.transport].withCredentials,
      extraHeaders: p.api.headers,
      forceNew: true,
      reconnection: false,
      timeout: 10_000,
    });
    p.socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => {
        resolve();
      });
      socket.once('connect_error', (error: Error) => {
        reject(error);
      });
    });
    const ack = (await socket
      .timeout(10_000)
      .emitWithAck('subscribe', { scope: 'board', id: state.boardId })) as { ok: boolean };
    if (!ack.ok) throw new Error('The board subscription was refused');
    socket.on('invalidate', (signal: { scope: string; id: string }) => {
      if (signal.scope === 'board' && signal.id === state.boardId) scheduleRefetch(p);
    });
    // Either event silently stops this observer's refetches; the report names it, so a never-observed
    // change can be told from a signal the server never sent.
    socket.on('disconnect', (reason: string) => {
      if (finishing) return;
      p.disconnects.push({
        afterSeconds: secondsSinceStart(),
        reason: p.dropped ? 'dropped on purpose' : reason,
      });
    });
    socket.on('subscription.revoked', () => {
      p.revoked += 1;
    });
  }

  async function perform(
    kind: string,
    work: () => Promise<'ok' | 'skipped' | { refused: string }>,
  ): Promise<void> {
    const stats = counter(kind);
    const started = performance.now();
    try {
      const result = await work();
      if (result === 'ok') stats.ok += 1;
      else if (result === 'skipped') stats.skipped += 1;
      else stats.refused[result.refused] = (stats.refused[result.refused] ?? 0) + 1;
      if (result === 'ok') commandMs.push(performance.now() - started);
    } catch {
      stats.errors += 1;
    }
  }

  const answered = (answer: { status: number; code: string }): 'ok' | { refused: string } =>
    answer.status === 200 && answer.code === 'OK'
      ? 'ok'
      : { refused: answer.code || String(answer.status) };

  // The cards a user may take a workflow step on, and the step, from its latest summary.
  const stepFor = (p: Participant, status: string, card: SummaryCard): string | null => {
    if (card.heldRoles.length > 0 || card.openCase !== null || card.deletion !== null) return null;
    if (card.assignee.id === p.userId) {
      return status === 'TO_DO' ? 'start' : status === 'IN_PROGRESS' ? 'submit' : null;
    }
    if (card.reviewer?.id === p.userId) {
      return status === 'AWAITING_REVIEW'
        ? 'begin-review'
        : status === 'IN_REVIEW'
          ? 'request-revision'
          : null;
    }
    return null;
  };

  const workflowStep = (p: Participant) =>
    perform('workflow', async () => {
      const candidates = (p.snapshot?.cards ?? []).filter(
        (card) => stepFor(p, card.status, card) !== null,
      );
      const card = pick(candidates);
      if (card === undefined) return 'skipped';
      let outcome: 'ok' | 'skipped' | { refused: string } = 'skipped';
      await withCard(card.id, async () => {
        const read = await p.api.call('GET', `/cards/${card.id}`);
        const detail = read.data as SummaryCard & { version: number; contextRef: string };
        const step = read.status === 200 ? stepFor(p, detail.status, detail) : null;
        if (step === null) return;
        const answer = await p.api.call('POST', `/cards/${card.id}/${step}`, {
          operationId: uuidv7(),
          expectedVersion: detail.version,
          contextRef: detail.contextRef,
          ...(step === 'submit' ? { workSummary: 'Load summary' } : {}),
          ...(step === 'request-revision' ? { reason: 'Load revision' } : {}),
        });
        const at = performance.now();
        outcome = answered(answer);
        if (outcome === 'ok' && measuring) {
          recorder.recordChange({
            writer: p.index,
            at,
            cardId: card.id,
            version: (answer.data as { version: number }).version,
          });
        }
      });
      return outcome;
    });

  // The counter only rotates the edited field; a title gets the time, so a dataset that earlier runs
  // edited never already holds the new title (an edit that changes nothing is refused).
  let edits = 0;
  const editMetadata = (p: Participant) =>
    perform('edit', async () => {
      const card = pick(
        (p.snapshot?.cards ?? []).filter(
          (candidate) =>
            ['TO_DO', 'IN_PROGRESS'].includes(candidate.status) &&
            candidate.openCase === null &&
            candidate.deletion === null,
        ),
      );
      if (card === undefined) return 'skipped';
      let outcome: 'ok' | 'skipped' | { refused: string } = 'skipped';
      await withCard(card.id, async () => {
        const read = await p.api.call('GET', `/cards/${card.id}`);
        if (read.status !== 200) return;
        const detail = read.data as {
          title: string;
          priority: string;
          version: number;
          contextRef: string;
        };
        edits += 1;
        const field = edits % 3;
        const change =
          field === 0
            ? { title: `${detail.title.replace(/ e\d+$/, '')} e${String(Date.now())}` }
            : field === 1
              ? { priority: ['HIGH', 'NORMAL', 'LOW'].find((value) => value !== detail.priority) }
              : {
                  dueAt: new Date(
                    Date.now() + (1 + Math.floor(random() * 60)) * 86_400_000,
                  ).toISOString(),
                };
        const answer = await p.api.call('PATCH', `/cards/${card.id}`, {
          operationId: uuidv7(),
          expectedVersion: detail.version,
          contextRef: detail.contextRef,
          ...change,
        });
        const at = performance.now();
        outcome = answered(answer);
        // A refusal is reported with the field it concerned: names and codes only, never a value.
        if (outcome !== 'ok')
          outcome = { refused: `${outcome.refused}:${Object.keys(change)[0] ?? ''}` };
        if (outcome === 'ok' && measuring) {
          recorder.recordChange({
            writer: p.index,
            at,
            cardId: card.id,
            version: (answer.data as { version: number }).version,
          });
        }
      });
      return outcome;
    });

  const move = (p: Participant) =>
    perform('move', async () => {
      const fresh = await refresh(p, false);
      const column = pick((fresh?.columns ?? []).filter((candidate) => candidate.ids.length >= 3));
      const movedId = pick(column?.ids ?? []);
      if (fresh === null || column === undefined || movedId === undefined) return 'skipped';
      const others = column.ids.filter((id) => id !== movedId);
      const slot = Math.floor(random() * (others.length + 1));
      let outcome: 'ok' | 'skipped' | { refused: string } = 'skipped';
      await withCard(movedId, async () => {
        const answer = await p.api.call('POST', `/cards/${movedId}/move`, {
          operationId: uuidv7(),
          boardRevision: fresh.revision,
          previousCardId: others[slot - 1] ?? null,
          nextCardId: others[slot] ?? null,
        });
        const at = performance.now();
        outcome = answered(answer);
        if (outcome === 'ok' && measuring) {
          recorder.recordChange({
            writer: p.index,
            at,
            boardRevision: (answer.data as { boardRevision: number }).boardRevision,
          });
        }
      });
      return outcome;
    });

  const writableCards = (p: Participant): SummaryCard[] =>
    (p.snapshot?.cards ?? []).filter(
      (card) => p.owner || card.assignee.id === p.userId || card.reviewer?.id === p.userId,
    );

  const comment = (p: Participant) =>
    perform('comment', async () => {
      const card = pick(writableCards(p));
      if (card === undefined) return 'skipped';
      return answered(
        await p.api.call('POST', `/cards/${card.id}/comments`, {
          operationId: uuidv7(),
          body: `Load comment ${String(Date.now())}`,
        }),
      );
    });

  const read = (p: Participant) =>
    perform('read', async () => {
      const card = pick(p.snapshot?.cards ?? []);
      if (card === undefined) return 'skipped';
      const detail = await p.api.call('GET', `/cards/${card.id}`);
      const comments = await p.api.call('GET', `/cards/${card.id}/comments?limit=50`);
      if (detail.status === 200)
        rememberFiles(card.id, detail.data as { attachments: { id: string }[] });
      return detail.status === 200 && comments.status === 200
        ? 'ok'
        : { refused: String(detail.status) };
    });

  const upload = (p: Participant) =>
    perform('upload', async () => {
      const card = pick(
        writableCards(p).filter(
          (candidate) =>
            ['TO_DO', 'IN_PROGRESS'].includes(candidate.status) &&
            (fileCount.get(candidate.id) ?? 0) < 5,
        ),
      );
      if (card === undefined) return 'skipped';
      const size = 16_384 + Math.floor(random() * 496) * 1024;
      const name = `load-upload-${String(Date.now())}.txt`;
      const done = concurrency.enter('upload');
      let response: Response;
      let attempt: { code: string; data?: { uploadAttemptId: string } };
      try {
        response = await p.api.raw('POST', `/cards/${card.id}/upload-attempts?filename=${name}`, {
          body: new Uint8Array(fileBytes(name, size)),
          type: 'application/octet-stream',
        });
        attempt = (await response.json()) as typeof attempt;
      } finally {
        done();
      }
      if (response.status !== 200 || attempt.data === undefined) return { refused: attempt.code };
      let outcome: 'ok' | 'skipped' | { refused: string } = 'skipped';
      await withCard(card.id, async () => {
        const detail = await p.api.call('GET', `/cards/${card.id}`);
        const base = detail.data as { version: number; contextRef: string };
        const answer = await p.api.call('POST', `/cards/${card.id}/attachments`, {
          operationId: uuidv7(),
          expectedVersion: base.version,
          contextRef: base.contextRef,
          uploadAttemptId: attempt.data?.uploadAttemptId,
        });
        outcome = answered(answer);
        if (outcome === 'ok') fileCount.set(card.id, (fileCount.get(card.id) ?? 0) + 1);
      });
      return outcome;
    });

  const download = (p: Participant) =>
    perform('download', async () => {
      const pool = [...attachments.values()].flat();
      const id = pick(pool);
      if (id === undefined) return 'skipped';
      const done = concurrency.enter('download');
      let response: Response;
      try {
        response = await p.api.raw('GET', `/attachments/${id}/content`);
        await response.arrayBuffer();
      } finally {
        done();
      }
      return response.status === 200 || response.status === 206
        ? 'ok'
        : { refused: String(response.status) };
    });

  // Setup: sessions, sockets, the first summaries and the card details the downloads start from.
  for (const p of participants) await p.api.login(state.users[p.index]?.email ?? '');
  await Promise.all(participants.map((p) => connect(p)));
  await Promise.all(participants.map((p) => refresh(p)));
  const first = participants[0];
  if (first === undefined) throw new Error('No participant');
  for (const card of first.snapshot?.cards ?? []) {
    const detail = await first.api.call('GET', `/cards/${card.id}`);
    if (detail.status === 200)
      rememberFiles(card.id, detail.data as { attachments: { id: string }[] });
  }

  // Samplers: pg_stat_activity and docker stats, in the background, never inside a request.
  const dbSamples: ConnectionRow[][] = [];
  const containerSamples: ContainerStat[][] = [];
  const postgres = `${options.project}-postgres-1`;
  const timers: NodeJS.Timeout[] = [];
  let sampling = false;
  timers.push(
    setInterval(() => {
      if (sampling) return;
      sampling = true;
      void (async () => {
        const text = await dockerLines([
          'exec',
          postgres,
          'psql',
          '-U',
          'workaholyx',
          '-d',
          'workaholyx',
          '-Atc',
          // Not the sampler's own backend; the application name tells the API's pool from the worker's.
          "SELECT coalesce(application_name,''), coalesce(state,''), coalesce(wait_event_type,''), coalesce(wait_event,''), count(*) FROM pg_stat_activity WHERE datname = 'workaholyx' AND backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY 1, 2, 3, 4",
        ]);
        dbSamples.push(parsePgActivity(text));
        concurrency.sample();
        containerSamples.push(
          parseDockerStats(
            await dockerLines(['stats', '--no-stream', '--format', 'json']),
            `${options.project}-`,
          ),
        );
        sampling = false;
      })();
    }, 5000),
  );

  const loadAverageStart = loadavg();
  const dockerHost = (
    await dockerLines(['info', '--format', '{{.NCPU}} CPUs {{.MemTotal}} bytes'])
  ).trim();

  // The scheduled mix: open loop, one timer per user and action, jittered from the seed.
  const stoppers: (() => void)[] = [];
  const schedule = (
    p: Participant,
    perMinute: number,
    action: (p: Participant) => Promise<void>,
  ) => {
    if (perMinute <= 0) return;
    const period = 60_000 / perMinute;
    let timer: NodeJS.Timeout;
    const tick = (): void => {
      if (!issuing) return;
      void action(p);
      timer = setTimeout(tick, period * (0.8 + 0.4 * random()));
    };
    timer = setTimeout(tick, random() * period);
    stoppers.push(() => {
      clearTimeout(timer);
    });
  };
  for (const p of participants) {
    schedule(p, RATES.workflowPerMinute, workflowStep);
    schedule(p, RATES.commentPerMinute, comment);
    schedule(p, RATES.readPerMinute, read);
    schedule(p, RATES.uploadPerHour / 60, upload);
    schedule(p, RATES.downloadPerHour / 60, download);
    if (p.owner) {
      schedule(p, RATES.ownerEditPerMinute, editMetadata);
      schedule(p, RATES.ownerMovePerMinute, move);
    }
  }

  const startedAt = Date.now();
  await sleep(options.warmupSeconds * 1000);
  measuring = true;
  const measuredFrom = Date.now();
  if (options.dropObserver !== null) {
    await sleep(Math.min(30_000, (options.durationSeconds * 1000) / 4));
    const dropped = participants.find((p) => p.index === options.dropObserver);
    if (dropped !== undefined) {
      dropped.observing = false;
      dropped.dropped = true;
      dropped.socket?.disconnect();
    }
    await sleep(options.durationSeconds * 1000 - (Date.now() - measuredFrom));
  } else {
    await sleep(options.durationSeconds * 1000);
  }
  measuring = false;
  issuing = false;
  for (const stop of stoppers) stop();
  await sleep(options.graceSeconds * 1000);
  for (const timer of timers) clearInterval(timer);
  finishing = true;
  for (const p of participants) p.socket?.disconnect();
  const finishedAt = Date.now();

  const latency = recorder.summary();
  const unseenByObserver = recorder.unseenByObserver();
  const kinds = Object.fromEntries(counters);
  const sortedReads = [...summaryReadMs].sort((a, b) => a - b);
  const sortedCommands = [...commandMs].sort((a, b) => a - b);
  return {
    environment: {
      host: `${platform()} ${arch()}, ${String(cpus().length)} CPUs, ${String(Math.round(totalmem() / 1024 ** 3))} GiB`,
      dockerVm: dockerHost,
      loadAverageStart: loadAverageStart.map((value) => Number(value.toFixed(2))),
      loadAverageEnd: loadavg().map((value) => Number(value.toFixed(2))),
      containerCpuLimit:
        'cpus: 2 on caddy, api, worker and postgres; their total is checked against two cores. MinIO and Mailpit are listed but not counted (CPU burst credits are not modelled)',
    },
    run: {
      datasetPlanHash: state.planHash,
      users: participants.length,
      rates: RATES,
      warmupSeconds: options.warmupSeconds,
      measuredSeconds: options.durationSeconds,
      graceSeconds: options.graceSeconds,
      droppedObserver: options.dropObserver,
      transport: options.transport,
      wallSeconds: Math.round((finishedAt - startedAt) / 1000),
    },
    latency,
    observers: observerRows(
      participants.map((p) => ({
        user: p.index,
        disconnects: p.disconnects,
        revoked: p.revoked,
        refetchErrors: p.refetchErrors,
        dropped: p.dropped,
        refetching: p.refetching,
      })),
      unseenByObserver,
    ),
    transfers: concurrency.summary(),
    requests: kinds,
    boardReadMs: { p50: percentile(sortedReads, 50), p95: percentile(sortedReads, 95) },
    commandMs: { p50: percentile(sortedCommands, 50), p95: percentile(sortedCommands, 95) },
    database: summarizeDb(dbSamples, API_POOL_MAX),
    containers: summarizeContainers(containerSamples),
  };
}

function flag(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args[at + 1];
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const label = flag(args, 'label') ?? 'default';
  const baseUrl = flag(args, 'base-url') ?? 'http://127.0.0.1:8080';
  assertLoopback(baseUrl);
  process.env.MAILPIT_UI_PORT ??= '18025';
  if (command === 'dataset') {
    const plan = buildPlan(Number(flag(args, 'seed') ?? DEFAULT_SEED));
    const state = await buildDataset({
      baseUrl,
      label,
      plan,
      log: (line) => {
        console.log(line);
      },
    });
    const shape = await readBackShape(state);
    console.log(
      JSON.stringify({
        label,
        planHash: plan.hash,
        shapeHash: shape,
        shapeMatchesPlan: shape === expectedShape(plan),
      }),
    );
  } else if (command === 'run') {
    const state = await loadState(label);
    const report = await runLoad(state, {
      users: Number(flag(args, 'users') ?? 15),
      durationSeconds: Number(flag(args, 'duration') ?? 900),
      warmupSeconds: Number(flag(args, 'warmup') ?? 120),
      graceSeconds: Number(flag(args, 'grace') ?? 10),
      dropObserver:
        flag(args, 'drop-observer') === undefined ? null : Number(flag(args, 'drop-observer')),
      project: flag(args, 'project') ?? 'workaholyx-load',
      transport: parseTransport(flag(args, 'transport') ?? 'websocket'),
    });
    console.log(JSON.stringify(report, null, 2));
  } else {
    throw new Error('Usage: load dataset|run --label <name> (see docs/guide.md, "Load test")');
  }
  process.exit(0);
}

// Run only as the entry file: the spec imports this module for its constants and checks.
if (process.argv[1]?.endsWith('driver.ts') === true && process.env.JEST_WORKER_ID === undefined) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'The load tool failed');
    process.exit(1);
  });
}
