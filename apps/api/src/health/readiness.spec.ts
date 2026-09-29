import { describe, expect, it } from '@jest/globals';

import { type DependencyResult, evaluateReadiness } from './readiness.js';

const up = (name: string, severity: DependencyResult['severity']): DependencyResult => ({
  name,
  severity,
  state: 'up',
});
const down = (name: string, severity: DependencyResult['severity']): DependencyResult => ({
  name,
  severity,
  state: 'down',
});

describe('evaluateReadiness', () => {
  it.each([
    ['everything up', [up('database', 'required'), up('storage', 'degraded')], 'ready'],
    ['no dependency at all', [], 'ready'],
    [
      'a required dependency down',
      [down('database', 'required'), up('storage', 'degraded')],
      'not_ready',
    ],
    [
      'a degraded-only dependency down',
      [up('database', 'required'), down('storage', 'degraded')],
      'degraded',
    ],
    ['both down', [down('database', 'required'), down('storage', 'degraded')], 'not_ready'],
    [
      'several degraded-only dependencies down',
      [up('database', 'required'), down('storage', 'degraded'), down('redis', 'degraded')],
      'degraded',
    ],
  ] as const)('%s → %s', (_label, results, expected) => {
    expect(evaluateReadiness(results).status).toBe(expected);
  });

  it('reports only the name and state of each dependency', () => {
    expect(evaluateReadiness([down('database', 'required'), up('storage', 'degraded')])).toEqual({
      status: 'not_ready',
      checks: { database: 'down', storage: 'up' },
    });
  });
});
