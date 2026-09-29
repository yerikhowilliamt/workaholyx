// Readiness model (System Design §7.4 and §8.2). A dependency is `required`
// (its failure makes the process not ready: the database blocks authoritative
// commands) or `degraded` (its failure leaves the process ready but limited:
// S3 blocks only upload finalization; B3 adds Redis the same way).

export type DependencyState = 'up' | 'down';
export type Severity = 'required' | 'degraded';
export type ReadinessStatus = 'ready' | 'degraded' | 'not_ready';

/**
 * What a readiness endpoint or file exposes. The states are all it says: no
 * host name, credential, reason or provider response (System Design §8.2).
 */
export interface ReadinessReport {
  readonly status: ReadinessStatus;
  readonly checks: Readonly<Record<string, DependencyState>>;
}

export interface DependencyResult {
  readonly name: string;
  readonly severity: Severity;
  readonly state: DependencyState;
}

export function evaluateReadiness(results: readonly DependencyResult[]): ReadinessReport {
  const down = results.filter((result) => result.state === 'down');
  const status: ReadinessStatus = down.some((result) => result.severity === 'required')
    ? 'not_ready'
    : down.length > 0
      ? 'degraded'
      : 'ready';
  return {
    status,
    checks: Object.fromEntries(results.map((result) => [result.name, result.state])),
  };
}
