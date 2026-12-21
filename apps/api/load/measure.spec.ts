import {
  CPU_LIMIT_PERCENT,
  Recorder,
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

describe('samples', () => {
  it('parses the rows psql prints and summarizes lock waits', () => {
    const rows = parsePgActivity(
      'active|Lock|transactionid|2\nidle|Client|ClientRead|5\nactive|||1\n',
    );
    expect(rows).toEqual([
      { state: 'active', waitEventType: 'Lock', waitEvent: 'transactionid', count: 2 },
      { state: 'idle', waitEventType: 'Client', waitEvent: 'ClientRead', count: 5 },
      { state: 'active', waitEventType: '', waitEvent: '', count: 1 },
    ]);
    expect(summarizeDb([rows, []])).toEqual({
      samples: 2,
      maxConnections: 8,
      maxActive: 3,
      samplesWithLockWait: 1,
      maxByWaitEvent: { 'Lock:transactionid': 2 },
    });
  });

  const stats = (cpu: number[]) =>
    cpu.map((cpuPercent, index) => ({
      name: `c${String(index)}`,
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
