// Two measurements the V-13 run does not make, taken after it on the same stack:
//
//   history  how large a page of card history is and what reading it costs the API (a page holds
//            up to 25 changes, each of which can carry a description of 10,000 code points before
//            and after; the route has no rate limit): one reader at a time, then 3 and 5 readers
//            reading back to back, with the container's memory sampled while they read
//   uploads  what the API container holds while the most uploads one process accepts are in
//            flight (four bodies of up to 10,000,000 bytes, each read whole into memory), and that
//            the next one is refused
//
//   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON load/probes.ts history --label <label>
//   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON load/probes.ts uploads --label <label>
//
// They write to the dataset's cards (descriptions, upload attempts) with fake text, so they run on
// a stack that is torn down afterwards. They refuse an API address that is not on this machine,
// any Compose project but the load stack's, and a Docker client that points at another host.
// They print JSON with counts, sizes, times and codes only: never a description or a file.
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { promisify } from 'node:util';
import { Api, type DatasetState, loadState, userAddress, uuidv7 } from './dataset.ts';
import { assertLoopback } from './driver.ts';
import { parseDockerStats } from './measure.ts';

const run = promisify(execFile);

/** The one Compose project these tools may reach, through `docker stats` and (explain.ts) `docker exec`. */
export const LOAD_PROJECT = 'workaholyx-load';

/** A page of the card history as the route's largest `limit` allows (HISTORY_PAGE_LIMIT.max). */
export const HISTORY_PAGE_ITEMS = 25;

/** Whether a Docker endpoint is on this machine: a Unix socket or a Windows named pipe. */
export function isLocalDockerHost(host: string): boolean {
  return host.startsWith('unix://') || host.startsWith('npipe://');
}

/**
 * Refuses a Docker client that points at another host, whether by `DOCKER_HOST` or by the current
 * context: the statements of explain.ts and the container reads go through it, and the check of
 * the API address in `loadLocalState` does not see it.
 */
export async function assertLocalDocker(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const host =
    env.DOCKER_HOST ??
    (
      await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
    ).stdout.trim();
  if (!isLocalDockerHost(host)) {
    throw new Error('Refusing to run: the Docker client does not point at a local socket.');
  }
}

/** `three-byte` is U+20AC (3 bytes in UTF-8, raw in JSON); `control` is U+0001 (6 bytes escaped). */
export type TextKind = 'three-byte' | 'control';

export const DESCRIPTION_LENGTH = 10_000;

/** How long each concurrent-readers stretch of the history probe lasts. */
const CONCURRENT_SECONDS = 10;

/**
 * A description of exactly 10,000 code points that differs for every `index` (a repeat of the
 * same text is refused as unchanged): a four-digit counter, then the filler of its kind.
 */
export function descriptionOf(kind: TextKind, index: number): string {
  const filler = kind === 'three-byte' ? '\u20AC' : '\u0001';
  const head = String(index).padStart(4, '0');
  return head + filler.repeat(DESCRIPTION_LENGTH - head.length);
}

/** Bytes of the text as the API sends it inside a JSON string. */
export const jsonBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text));

export interface MemorySample {
  readonly at: number;
  readonly bytes: number;
}

export interface MemorySummary {
  readonly before: number;
  readonly peak: number;
  readonly after: number;
}

/** The container's memory before the window, its highest value inside it, and after it. */
export function summarizeMemory(
  samples: readonly MemorySample[],
  from: number,
  to: number,
): MemorySummary {
  const before = samples.filter((s) => s.at < from);
  const inside = samples.filter((s) => s.at >= from && s.at <= to);
  const after = samples.filter((s) => s.at > to);
  const last = (list: readonly MemorySample[]): number => list.at(-1)?.bytes ?? Number.NaN;
  return {
    before: last(before),
    peak: Math.max(...inside.map((s) => s.bytes)),
    after: last(after),
  };
}

/** The dataset's state file, for a target on this machine only: V-13 never runs on a deployed host. */
export async function loadLocalState(label: string): Promise<DatasetState> {
  const state = await loadState(label);
  assertLoopback(state.baseUrl);
  return state;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function apiStat(project: string): Promise<{ bytes: number; cpu: number; limit: number }> {
  const { stdout } = await run('docker', ['stats', '--no-stream', '--format', 'json'], {
    maxBuffer: 8 * 1024 * 1024,
  });
  const api = parseDockerStats(stdout, `${project}-`).find((s) => s.name === 'api-1');
  if (api === undefined) throw new Error('The API container is not running.');
  return { bytes: api.memBytes, cpu: api.cpuPercent, limit: api.memLimitBytes };
}

interface Card {
  readonly version: number;
  readonly contextRef: string;
}

async function history(label: string, project: string): Promise<object> {
  const state = await loadLocalState(label);
  const owners = state.users.slice(0, 5).map((u) => {
    const api = new Api(state.baseUrl, userAddress(u.index));
    return { api, email: u.email };
  });
  for (const owner of owners) await owner.api.login(owner.email);
  const reader = state.users[5];
  if (reader === undefined) throw new Error('The state file has no reader.');
  const readerApi = new Api(state.baseUrl, userAddress(reader.index));
  await readerApi.login(reader.email);

  const result: Record<string, unknown> = {};
  const kinds: TextKind[] = ['three-byte', 'control'];
  // A card in a review status has its fields locked, and the run moved cards through every
  // status: a card is taken for a kind when its first edit is accepted, a locked one is skipped.
  const used = new Set<string>();
  for (const kind of kinds) {
    const edit = async (cardId: string, i: number) => {
      const owner = owners[i % owners.length];
      if (owner === undefined) throw new Error('No owner');
      const detail = (await owner.api.expect(200, 'GET', `/cards/${cardId}`)) as Card;
      return owner.api.call('PATCH', `/cards/${cardId}`, {
        operationId: uuidv7(),
        expectedVersion: detail.version,
        contextRef: detail.contextRef,
        description: descriptionOf(kind, i),
      });
    };
    let card: { id: string } | undefined;
    let skippedLocked = 0;
    for (const candidate of state.cards) {
      if (used.has(candidate.id)) continue;
      if ((await edit(candidate.id, 0)).status === 200) {
        card = candidate;
        break;
      }
      skippedLocked += 1;
    }
    if (card === undefined) throw new Error('No card accepted an edit.');
    used.add(card.id);
    const edits = { ok: 1, refused: {} as Record<string, number>, skippedLocked };
    for (let i = 1; i < 100; i += 1) {
      const answer = await edit(card.id, i);
      if (answer.status === 200) edits.ok += 1;
      else edits.refused[answer.code] = (edits.refused[answer.code] ?? 0) + 1;
    }

    // The card has older changes too (the run edited it), so its pages differ: find the page with
    // the most bytes and read that one, which is the worst page this card can give.
    const page = async (cursor: string | null) => {
      const started = performance.now();
      const response = await readerApi.raw(
        'GET',
        `/cards/${card.id}/changes?limit=${String(HISTORY_PAGE_ITEMS)}${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      const body = Buffer.from(await response.arrayBuffer());
      const json = JSON.parse(body.toString('utf8')) as {
        data?: { id: string }[];
        meta?: { nextCursor?: string | null };
      };
      return {
        cursor,
        bytes: body.length,
        items: json.data?.length ?? 0,
        next: json.meta?.nextCursor ?? null,
        ms: performance.now() - started,
      };
    };
    const pages = [await page(null)];
    while (pages.at(-1)?.next != null) pages.push(await page(pages.at(-1)?.next ?? null));
    const largest = pages.reduce((a, b) => (b.bytes > a.bytes ? b : a));

    // A concurrent light request shows whether a page read stalls the API's event loop.
    const reading = new AbortController();
    let stallMs = 0;
    const heartbeat = (async () => {
      while (!reading.signal.aborted) {
        const started = performance.now();
        await fetch(`${state.baseUrl}/health/live`);
        stallMs = Math.max(stallMs, performance.now() - started);
        await sleep(25);
      }
    })();
    const reads: { bytes: number; ms: number }[] = [];
    const before = await apiStat(project);
    for (let i = 0; i < 20; i += 1) reads.push(await page(largest.cursor));
    reading.abort();
    await heartbeat;
    const after = await apiStat(project);
    // Readers back to back for a fixed time: a read lasts less than a `docker stats` sample, so
    // the container's memory is sampled over the whole stretch and the highest value is kept.
    const concurrent: object[] = [];
    for (const readers of [3, 5]) {
      const sampling = new AbortController();
      const samples: MemorySample[] = [];
      const sampler = (async () => {
        while (!sampling.signal.aborted) {
          samples.push({ at: Date.now(), bytes: (await apiStat(project)).bytes });
        }
      })();
      const idle = (await apiStat(project)).bytes;
      const from = Date.now();
      const until = from + CONCURRENT_SECONDS * 1000;
      let beat = 0;
      const pulse = (async () => {
        while (Date.now() < until) {
          const started = performance.now();
          await fetch(`${state.baseUrl}/health/live`);
          beat = Math.max(beat, performance.now() - started);
          await sleep(25);
        }
      })();
      const times: number[] = [];
      let failed = 0;
      await Promise.all(
        Array.from({ length: readers }, async () => {
          while (Date.now() < until) {
            try {
              times.push((await page(largest.cursor)).ms);
            } catch {
              failed += 1;
            }
          }
        }),
      );
      await pulse;
      sampling.abort();
      await sampler;
      const sorted = times.sort((a, b) => a - b);
      concurrent.push({
        readers,
        seconds: CONCURRENT_SECONDS,
        reads: sorted.length,
        failed,
        readMs: { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) },
        healthProbeMaxMs: beat,
        apiMemoryBytes: {
          idleBefore: idle,
          peak: summarizeMemory(samples, from, Date.now()).peak,
          samples: samples.length,
          limit: after.limit,
        },
      });
    }
    const ms = reads.map((r) => r.ms).sort((a, b) => a - b);
    result[kind] = {
      edits,
      pagesOfTheCard: pages.length,
      largestPage: { items: largest.items, bytes: largest.bytes },
      readMs: { min: ms[0], median: ms[Math.floor(ms.length / 2)], max: ms.at(-1) },
      healthProbeMaxMs: stallMs,
      concurrent,
      apiMemoryBytes: { before: before.bytes, after: after.bytes, limit: after.limit },
      jsonBytesOfOneDescription: jsonBytes(descriptionOf(kind, 0)),
    };
  }
  return { label, project, probe: 'history', result };
}

/** Opens one upload of `size` bytes and sends all but the last byte, then holds the request open. */
function holdUpload(
  api: Api,
  baseUrl: string,
  cardId: string,
  size: number,
): Promise<{ status: number; code: string; destroy: () => void }> {
  const url = new URL(`${baseUrl}/cards/${cardId}/upload-attempts?filename=probe.txt`);
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = request(
      url,
      {
        method: 'POST',
        headers: {
          ...api.headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
        },
      },
      (res) => {
        answered = true;
        let text = '';
        res.on('data', (piece: Buffer) => (text += piece.toString()));
        res.on('end', () => {
          const code = (JSON.parse(text || '{}') as { code?: string }).code ?? '';
          resolve({ status: res.statusCode ?? 0, code, destroy: () => req.destroy() });
        });
      },
    );
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    let sent = 0;
    const pump = (): void => {
      while (sent < size - 1) {
        const piece = chunk.subarray(0, Math.min(chunk.length, size - 1 - sent));
        sent += piece.length;
        if (!req.write(piece)) {
          req.once('drain', pump);
          return;
        }
      }
      // All but the last byte is in the server's hands: the slot is held, nothing more is sent.
      setTimeout(() => {
        if (!answered) resolve({ status: 0, code: '', destroy: () => req.destroy() });
      }, 0);
    };
    pump();
  });
}

async function uploads(label: string, project: string): Promise<object> {
  const state = await loadLocalState(label);
  const size = 10_000_000;
  // Five accounts, so no one of them nears its upload limit (60 an hour) with one body each.
  const users = state.users.slice(1, 6);
  const apis = await Promise.all(
    users.map(async (u) => {
      const api = new Api(state.baseUrl, userAddress(u.index));
      await api.login(u.email);
      return api;
    }),
  );
  const samples: MemorySample[] = [];
  const sampling = new AbortController();
  const sampler = (async () => {
    while (!sampling.signal.aborted) {
      samples.push({ at: Date.now(), bytes: (await apiStat(project)).bytes });
    }
  })();
  // Only a card in To Do or In Progress takes a file (FR-22), and a refused attempt still counts
  // against the account's upload limit, so the cards come from the board, not from trial uploads.
  const board = (await apis[0]?.expect(200, 'GET', `/boards/${state.boardId}`)) as {
    columns: { cards: { id: string; status: string }[] }[];
  };
  const cards = board.columns
    .flatMap((column) => column.cards)
    .filter((card) => card.status === 'TO_DO' || card.status === 'IN_PROGRESS')
    .map((card) => card.id);
  if (cards.length < 5) throw new Error('Fewer than five cards take a file.');
  await sleep(6000);
  const held: { status: number; code: string; destroy: () => void }[] = [];
  const from = Date.now();
  for (const [at, api] of apis.slice(0, 4).entries()) {
    held.push(await holdUpload(api, state.baseUrl, cards[at] ?? '', size));
  }
  await sleep(12_000);
  // The fifth body arrives while four are held: it must be refused, not queued.
  const fifthApi = apis[4];
  if (fifthApi === undefined) throw new Error('No fifth upload.');
  const refused = await fifthApi.raw(
    'POST',
    `/cards/${cards[4] ?? ''}/upload-attempts?filename=probe.txt`,
    {
      body: new Uint8Array(1024).fill(0x61),
      type: 'application/octet-stream',
    },
  );
  const refusedCode = ((await refused.json()) as { code?: string }).code;
  const to = Date.now();
  for (const upload of held) upload.destroy();
  await sleep(8000);
  sampling.abort();
  await sampler;
  return {
    label,
    project,
    probe: 'uploads',
    bodyBytes: size,
    heldBodies: held.filter((upload) => upload.status === 0).length,
    answeredEarly: held
      .filter((upload) => upload.status !== 0)
      .map((upload) => `${String(upload.status)} ${upload.code}`),
    fifth: { status: refused.status, code: refusedCode },
    samples: samples.length,
    apiMemoryBytes: summarizeMemory(samples, from, to),
    apiMemoryLimitBytes: (await apiStat(project)).limit,
  };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const at = args.indexOf('--label');
  const label = at < 0 ? undefined : args[at + 1];
  if (label === undefined) throw new Error('usage: probes.ts history|uploads --label <label>');
  const project = LOAD_PROJECT;
  await assertLocalDocker();
  const output =
    command === 'history'
      ? await history(label, project)
      : command === 'uploads'
        ? await uploads(label, project)
        : null;
  if (output === null) throw new Error('usage: probes.ts history|uploads --label <label>');
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exit(0);
}

if (process.argv[1]?.endsWith('probes.ts') === true && process.env.JEST_WORKER_ID === undefined) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
