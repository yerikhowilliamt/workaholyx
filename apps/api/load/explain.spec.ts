import { HISTORY_PAGE_LIMIT } from '@workaholyx/contracts';
import { CONFIGURED_VALUES } from '../src/common/config/configured-values';
import { JOB_RUNNER_DEFAULTS } from '../src/modules/jobs/job-runner';
import { MAINTENANCE_TICK_DEFAULTS } from '../src/modules/retention/maintenance-tick';
import {
  CODE_VALUES,
  type Ctx,
  SHAPES,
  maskLiterals,
  parseTiming,
  seqScanTables,
  summarizeRuns,
  wrapExplain,
} from './explain.ts';

const UUID = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ctx: Ctx = {
  organizationId: UUID,
  workspaceId: UUID,
  boardId: UUID,
  ownerId: UUID,
  memberId: UUID,
  cardId: UUID,
  cardIds: [UUID, UUID],
  changeId: UUID,
};

describe('the statements', () => {
  it('wraps every statement in BEGIN and ROLLBACK, so ANALYZE of a write leaves nothing', () => {
    expect(wrapExplain('SELECT 1;')).toBe(
      'BEGIN;\nEXPLAIN (ANALYZE, BUFFERS) SELECT 1;\nROLLBACK;\n',
    );
    for (const shape of SHAPES) {
      const script = wrapExplain(shape.sql(ctx), shape.prepare?.(ctx));
      expect(script.startsWith('BEGIN;\n')).toBe(true);
      expect(script.endsWith(';\nROLLBACK;\n')).toBe(true);
    }
  });

  it('has a shape for every query of ERD 5.4, with its source', () => {
    const ids = new Set(SHAPES.map((shape) => shape.id));
    const expected = Array.from({ length: 18 }, (_, i) => `Q-${String(i + 1).padStart(2, '0')}`);
    expect([...ids].sort()).toEqual(expected);
    for (const shape of SHAPES) expect(shape.source).not.toBe('');
  });

  it('marks every shape that writes, because ANALYZE runs it', () => {
    for (const shape of SHAPES) {
      const writes = /\b(UPDATE|DELETE FROM|INSERT INTO)\b/.test(shape.sql(ctx));
      expect(shape.write).toBe(writes);
    }
  });

  it("runs a shape's preparation inside the transaction, before the plan", () => {
    expect(wrapExplain('SELECT 1', 'INSERT INTO t VALUES (1);')).toBe(
      'BEGIN;\nINSERT INTO t VALUES (1);\nEXPLAIN (ANALYZE, BUFFERS) SELECT 1;\nROLLBACK;\n',
    );
  });

  it('plans the statement of the invitations list, on an index that is not empty', () => {
    const q16 = SHAPES.find((shape) => shape.id === 'Q-16');
    expect(q16?.sql(ctx)).toContain('i.email = (SELECT email FROM users WHERE id =');
    expect(q16?.sql(ctx)).toContain('JOIN organizations o');
    expect(q16?.prepare?.(ctx)).toContain("'PENDING'");
    expect(q16?.prepare?.(ctx)).toContain('ANALYZE invitations');
  });

  it("uses the code's own batch sizes, lease, retention and horizons", () => {
    expect(CODE_VALUES.historyPage).toBe(HISTORY_PAGE_LIMIT.max);
    const history = SHAPES.find((shape) => shape.id === 'Q-06');
    expect(history?.sql(ctx)).toContain(`LIMIT ${String(HISTORY_PAGE_LIMIT.max + 1)}`);
    expect(CODE_VALUES.claimBatch).toBe(JOB_RUNNER_DEFAULTS.batchSize);
    expect(CODE_VALUES.leaseSeconds).toBe(JOB_RUNNER_DEFAULTS.leaseSeconds);
    expect(CODE_VALUES.sweepBatch).toBe(MAINTENANCE_TICK_DEFAULTS.batchSize);
    expect(CODE_VALUES.receiptRetentionSeconds).toBe(
      CONFIGURED_VALUES.operationIds.receiptRetentionSeconds,
    );
    // The sweep keeps an ID for its horizon plus a one-hour margin (retention-sweeps.ts).
    expect(CODE_VALUES.receiptIdHorizonSeconds).toBe(
      CONFIGURED_VALUES.operationIds.maxAgeSeconds + 3_600,
    );
    const claim = SHAPES.find((shape) => shape.variant.startsWith('job claim'));
    expect(claim?.sql(ctx)).toContain(`LIMIT ${String(JOB_RUNNER_DEFAULTS.batchSize)} FOR UPDATE`);
    const sweep = SHAPES.find((shape) => shape.variant.startsWith('receipts past retention'));
    expect(sweep?.sql(ctx)).toContain(`LIMIT ${String(MAINTENANCE_TICK_DEFAULTS.batchSize)}`);
    expect(sweep?.sql(ctx)).toContain(String(CODE_VALUES.receiptIdHorizonSeconds));
  });
});

describe('the plans', () => {
  it('replaces text literals, keeps UUIDs, enum codes and times', () => {
    const plan = [
      "Filter: ((email = 'person@load.test'::text) AND (status = 'PENDING'::invitation_status))",
      `Index Cond: (card_id = '${UUID}'::uuid)`,
      "Filter: (created_at < '2026-12-21 13:00:00+07'::timestamp with time zone)",
      "Filter: (title = 'Plan the launch'::text)",
    ].join('\n');
    const masked = maskLiterals(plan);
    expect(masked).not.toContain('person@load.test');
    expect(masked).not.toContain('Plan the launch');
    expect(masked).toContain("'PENDING'::invitation_status");
    expect(masked).toContain(`'${UUID}'::uuid`);
    expect(masked).toContain("'2026-12-21 13:00:00+07'");
  });

  it('reads both times and refuses an output without them', () => {
    expect(parseTiming('Planning Time: 0.250 ms\nExecution Time: 1.500 ms')).toEqual({
      executionMs: 1.5,
      planningMs: 0.25,
    });
    expect(() => parseTiming('Execution Time: 1.5 ms')).toThrow('Planning Time');
  });

  it('lists a sequentially scanned table once', () => {
    const plan =
      '  ->  Seq Scan on cards c\n  ->  Seq Scan on cards d\n  ->  Index Scan using x on users';
    expect(seqScanTables(plan)).toEqual(['cards']);
  });

  it('summarizes runs by minimum, median and maximum', () => {
    expect(summarizeRuns([5, 1, 3, 2, 4])).toEqual({ min: 1, median: 3, max: 5 });
    expect(() => summarizeRuns([])).toThrow();
  });
});
