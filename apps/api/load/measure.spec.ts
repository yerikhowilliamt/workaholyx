import {
  API_APPLICATION,
  CPU_LIMIT_PERCENT,
  Concurrency,
  Recorder,
  observerRows,
  WORKER_APPLICATION,
  parseDockerStats,
  parsePgActivity,
  percentile,
  summarizeContainers,
  summarizeDb,
} from './measure.ts';

const observation = (
  observer: number,
  at: number,
  boardRevision: number,
  versions: object = {},
) => ({
  observer,
  at,
  boardRevision,
  versions: new Map(Object.entries(versions) as [string, number][]),
});

describe('percentile', () => {
  it('percentiles: takes the nearest rank, not an interpolation', () => {
    const sorted = Array.from({ length: 20 }, (_, index) => index + 1);
    expect(percentile(sorted, 50)).toBe(10);
    expect(percentile(sorted, 95)).toBe(19);
    expect(percentile(sorted, 100)).toBe(20);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNull();
  });
});

describe('Recorder', () => {
  it('latency from response to the first observation that shows the change', () => {
    const recorder = new Recorder([0, 1]);
    recorder.recordChange({ writer: 0, at: 1000, cardId: 'card-a', version: 3 });
    recorder.recordObservation(observation(1, 1100, 9, { 'card-a': 2 }));
    recorder.recordObservation(observation(1, 1250, 10, { 'card-a': 3 }));
    recorder.recordObservation(observation(1, 5000, 11, { 'card-a': 4 }));
    const summary = recorder.summary();
    expect(summary).toMatchObject({ changes: 1, eligible: 1, neverObserved: 0, p50Ms: 250 });
    expect(summary.withinTwoSecondsRatio).toBe(1);
  });

  it('a move is shown by a board revision at or above the answered one', () => {
    const recorder = new Recorder([0, 1]);
    recorder.recordChange({ writer: 0, at: 0, boardRevision: 7 });
    recorder.recordObservation(observation(1, 10, 6));
    expect(recorder.summary().neverObserved).toBe(1);
    recorder.recordObservation(observation(1, 40, 7));
    expect(recorder.summary()).toMatchObject({ neverObserved: 0, p50Ms: 40 });
  });

  it('never observed: an observer that never reads the change fails it', () => {
    const recorder = new Recorder([0, 1, 2]);
    recorder.recordChange({ writer: 0, at: 0, cardId: 'card-a', version: 1 });
    recorder.recordObservation(observation(1, 30, 1, { 'card-a': 1 }));
    recorder.recordObservation(observation(2, 40, 0, { 'card-a': 0 }));
    expect(recorder.summary()).toMatchObject({ eligible: 2, neverObserved: 1 });
    expect(recorder.summary().withinTwoSecondsRatio).toBe(0.5);
  });

  it('writer is not eligible: the user who made the change does not observe it', () => {
    const recorder = new Recorder([0, 1]);
    recorder.recordChange({ writer: 0, at: 0, cardId: 'card-a', version: 1 });
    recorder.recordChange({ writer: 1, at: 0, cardId: 'card-b', version: 1 });
    expect(recorder.summary()).toMatchObject({ changes: 2, eligible: 2, neverObserved: 2 });
  });

  it('an observation that finished before the answer was read counts as zero latency', () => {
    const recorder = new Recorder([0, 1]);
    recorder.recordObservation(observation(1, 90, 5, { 'card-a': 2 }));
    recorder.recordChange({ writer: 0, at: 100, cardId: 'card-a', version: 2 });
    expect(recorder.summary()).toMatchObject({ eligible: 1, neverObserved: 0, maxMs: 0 });
  });

  it('an observation that completed before the answer was registered counts as zero latency', () => {
    const recorder = new Recorder([0, 1]);
    recorder.recordChange({ writer: 0, at: 100, cardId: 'card-a', version: 2 });
    recorder.recordObservation(observation(1, 90, 5, { 'card-a': 2 }));
    expect(recorder.summary()).toMatchObject({ eligible: 1, neverObserved: 0, maxMs: 0 });
  });

  it('a late delivery is counted as late, not as never observed', () => {
    const recorder = new Recorder([0, 1]);
    recorder.recordChange({ writer: 0, at: 0, cardId: 'card-a', version: 1 });
    recorder.recordObservation(observation(1, 3000, 1, { 'card-a': 1 }));
    expect(recorder.summary()).toMatchObject({ neverObserved: 0, maxMs: 3000 });
    expect(recorder.summary().withinTwoSecondsRatio).toBe(0);
  });
});

describe('attribution', () => {
  it('counts the never-observed changes of each observer, so one lost observer can be told apart', () => {
    const recorder = new Recorder([0, 1, 2]);
    recorder.recordChange({ writer: 0, at: 0, cardId: 'card-a', version: 1 });
    recorder.recordChange({ writer: 0, at: 10, cardId: 'card-a', version: 2 });
    recorder.recordObservation(observation(1, 50, 1, { 'card-a': 2 }));
    expect(recorder.unseenByObserver()).toEqual({ 0: 0, 1: 0, 2: 2 });
    expect(recorder.summary().neverObserved).toBe(2);
  });
});

describe('observer rows', () => {
  it('marks an observer whose board read was still running when the wait ended', () => {
    const state = { disconnects: [], revoked: 0, refetchErrors: 0, dropped: false };
    const rows = observerRows(
      [
        { ...state, user: 0, refetching: true },
        { ...state, user: 1, refetching: false },
      ],
      { 0: 3 },
    );
    expect(rows).toEqual([
      expect.objectContaining({ user: 0, neverObserved: 3, refetchRunningAtEnd: true }),
      expect.objectContaining({ user: 1, neverObserved: 0, refetchRunningAtEnd: false }),
    ]);
  });
});

describe('transfer concurrency', () => {
  it('records the most uploads and downloads in flight at once and the count at each sample', () => {
    const concurrency = new Concurrency();
    const endUploadA = concurrency.enter('upload');
    const endUploadB = concurrency.enter('upload');
    const endDownload = concurrency.enter('download');
    concurrency.sample();
    endUploadA();
    endUploadA();
    concurrency.sample();
    endUploadB();
    endDownload();
    concurrency.enter('upload');
    expect(concurrency.summary()).toEqual({
      maxByKind: { upload: 2, download: 1 },
      maxTotal: 3,
      atSamples: [3, 2],
    });
  });
});

describe('samples', () => {
  it('parses the rows psql prints and summarizes lock waits', () => {
    const rows = parsePgActivity(
      `${API_APPLICATION}|active|Lock|transactionid|2\n${WORKER_APPLICATION}|idle|Client|ClientRead|5\n|active|||1\n`,
    );
    expect(rows).toEqual([
      {
        application: API_APPLICATION,
        state: 'active',
        waitEventType: 'Lock',
        waitEvent: 'transactionid',
        count: 2,
      },
      {
        application: WORKER_APPLICATION,
        state: 'idle',
        waitEventType: 'Client',
        waitEvent: 'ClientRead',
        count: 5,
      },
      { application: '', state: 'active', waitEventType: '', waitEvent: '', count: 1 },
    ]);
    expect(summarizeDb([rows, []], 10)).toEqual({
      samples: 2,
      maxConnections: 8,
      maxActive: 3,
      api: { maxConnections: 2, maxInUse: 2, poolMax: 10, samplesAtPoolMax: 0 },
      worker: { maxConnections: 5, maxInUse: 0 },
      samplesWithLockWait: 1,
      maxByWaitEvent: { 'Lock:transactionid': 2 },
    });
  });

  it('pool saturation: counts the samples in which every connection of the API pool is in use', () => {
    const row = (application: string, state: string, count: number) => ({
      application,
      state,
      waitEventType: '',
      waitEvent: '',
      count,
    });
    const summary = summarizeDb(
      [
        // 8 running and 2 holding a transaction open: all 10 in use.
        [row(API_APPLICATION, 'active', 8), row(API_APPLICATION, 'idle in transaction', 2)],
        // 10 connections, but 3 idle: the pool still has free connections.
        [row(API_APPLICATION, 'active', 7), row(API_APPLICATION, 'idle', 3)],
        // The worker's busy connections are not the API's pool.
        [row(WORKER_APPLICATION, 'active', 12), row(API_APPLICATION, 'idle', 10)],
      ],
      10,
    );
    expect(summary.api).toEqual({
      maxConnections: 10,
      maxInUse: 10,
      poolMax: 10,
      samplesAtPoolMax: 1,
    });
    expect(summary.worker).toEqual({ maxConnections: 12, maxInUse: 12 });
  });

  const HOST = ['caddy-1', 'api-1', 'worker-1'];
  const stats = (cpu: number[]) =>
    cpu.map((cpuPercent, index) => ({
      name: HOST[index] ?? 'minio-1',
      cpuPercent,
      memBytes: 1,
      memLimitBytes: 2,
    }));

  it('flags CPU above two cores', () => {
    const summary = summarizeContainers([stats([100, 100]), stats([100, 100.5]), stats([20])]);
    expect(CPU_LIMIT_PERCENT).toBe(200);
    expect(summary.samplesAboveTwoCores).toBe(1);
    expect(summary.maxTotalCpuPercent).toBe(200.5);
  });

  it('counts only the services that run on the host against two cores', () => {
    // MinIO and Mailpit stand in for services outside the host: listed, never added to the total.
    const named = (name: string, cpuPercent: number) => ({
      name,
      cpuPercent,
      memBytes: 1,
      memLimitBytes: 2,
    });
    const summary = summarizeContainers([
      [named('api-1', 120), named('postgres-1', 60), named('minio-1', 90), named('mailpit-1', 40)],
    ]);
    expect(summary.maxTotalCpuPercent).toBe(180);
    expect(summary.samplesAboveTwoCores).toBe(0);
    expect(Object.keys(summary.perContainer)).toContain('minio-1');
  });

  it('parses docker stats lines of the project only', () => {
    const line = (name: string) =>
      JSON.stringify({ Name: name, CPUPerc: '12.50%', MemUsage: '10.5MiB / 384MiB' });
    const parsed = parseDockerStats(
      `${line('workaholyx-load-api-1')}\n${line('other-api-1')}\n`,
      'workaholyx-load-',
    );
    expect(parsed).toEqual([
      {
        name: 'api-1',
        cpuPercent: 12.5,
        memBytes: 10.5 * 1024 ** 2,
        memLimitBytes: 384 * 1024 ** 2,
      },
    ]);
  });
});
