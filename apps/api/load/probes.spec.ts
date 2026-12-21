import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DESCRIPTION_LENGTH,
  descriptionOf,
  jsonBytes,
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
