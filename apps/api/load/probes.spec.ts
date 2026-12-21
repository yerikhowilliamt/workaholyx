import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HISTORY_PAGE_LIMIT } from '@workaholyx/contracts';
import {
  assertLocalDocker,
  DESCRIPTION_LENGTH,
  descriptionOf,
  HISTORY_PAGE_ITEMS,
  isLocalDockerHost,
  jsonBytes,
  LOAD_PROJECT,
  loadLocalState,
  summarizeMemory,
} from './probes.ts';

describe('the history probe text', () => {
  it('is exactly 10,000 code points and differs for every edit', () => {
    for (const kind of ['three-byte', 'control'] as const) {
      expect(Array.from(descriptionOf(kind, 7))).toHaveLength(DESCRIPTION_LENGTH);
      expect(descriptionOf(kind, 7)).not.toBe(descriptionOf(kind, 8));
    }
  });

  it('costs 3 bytes a character as written and 6 as a JSON escape', () => {
    const three = jsonBytes(descriptionOf('three-byte', 0));
    const control = jsonBytes(descriptionOf('control', 0));
    expect(three).toBeGreaterThan(29_000);
    expect(three).toBeLessThan(31_000);
    expect(control).toBeGreaterThan(59_000);
    expect(control).toBeLessThan(61_000);
  });
});

describe('summarizeMemory', () => {
  it('takes the highest value inside the window, not the last one', () => {
    const samples = [
      { at: 1, bytes: 100 },
      { at: 5, bytes: 300 },
      { at: 6, bytes: 200 },
      { at: 9, bytes: 150 },
    ];
    expect(summarizeMemory(samples, 4, 7)).toEqual({ before: 100, peak: 300, after: 150 });
  });
});

describe('loadLocalState', () => {
  const state = (baseUrl: string) => JSON.stringify({ label: 'x', baseUrl });
  let directory = '';
  const saved = process.env.LOAD_STATE_DIR;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'probes-spec-'));
    process.env.LOAD_STATE_DIR = directory;
    await writeFile(join(directory, 'remote.json'), state('https://api.example.com'));
    await writeFile(join(directory, 'local.json'), state('http://127.0.0.1:8080'));
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.LOAD_STATE_DIR;
    else process.env.LOAD_STATE_DIR = saved;
  });

  it('refuses a target that is not on this machine', async () => {
    await expect(loadLocalState('remote')).rejects.toThrow('must be on this machine');
  });

  it('accepts a loopback target', async () => {
    await expect(loadLocalState('local')).resolves.toMatchObject({
      baseUrl: 'http://127.0.0.1:8080',
    });
  });
});

describe('what the tools may reach', () => {
  it("reads the history at the route's largest page", () => {
    expect(HISTORY_PAGE_ITEMS).toBe(HISTORY_PAGE_LIMIT.max);
  });

  it('works on the load stack only', () => {
    expect(LOAD_PROJECT).toBe('workaholyx-load');
  });

  it('refuses a Docker client that is not on this machine', async () => {
    expect(isLocalDockerHost('unix:///var/run/docker.sock')).toBe(true);
    expect(isLocalDockerHost('npipe:////./pipe/docker_engine')).toBe(true);
    expect(isLocalDockerHost('ssh://deploy@203.0.113.9')).toBe(false);
    expect(isLocalDockerHost('tcp://203.0.113.9:2375')).toBe(false);
    await expect(assertLocalDocker({ DOCKER_HOST: 'tcp://203.0.113.9:2375' })).rejects.toThrow(
      'local socket',
    );
    await expect(
      assertLocalDocker({ DOCKER_HOST: 'unix:///var/run/docker.sock' }),
    ).resolves.toBeUndefined();
  });
});
