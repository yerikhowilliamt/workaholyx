// The plans of the 18 query shapes of ERD §5.4 on the V-13 dataset (roadmap: EXPLAIN (ANALYZE,
// BUFFERS) for Q-01 to Q-18). Each shape is the SQL of the code that runs it, with the dataset's
// IDs written in as literals: the pg adapter sends an unnamed statement, so PostgreSQL plans it for
// the values it holds, which is what this does too. A shape with no caller in the code is written
// from the ERD and says so in its `source`.
//
//   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON load/explain.ts --label <label> [--runs 5]
//   (from apps/api, like the probes: it adds no script to package.json)
//
// Every statement runs inside BEGIN ... ROLLBACK, because ANALYZE executes it: a shape that writes
// (the job claim, the purge deletes) leaves nothing behind, and the report counts the rows of
// `jobs` and `operation_receipts` before and after to show it. Text of the dataset (an email) is
// masked in the printed plans; IDs, enum codes and times are kept. It refuses any target that is
// not this machine's load stack.
import { spawn } from 'node:child_process';
import { type DatasetState } from './dataset.ts';
import { loadLocalState } from './probes.ts';

/** What a shape needs from the dataset: IDs only, plus one email for the sign-in lookup. */
export interface Ctx {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly ownerId: string;
  readonly memberId: string;
  readonly memberEmail: string;
  readonly cardId: string;
  readonly cardIds: readonly string[];
  readonly changeId: string;
}

export interface Shape {
  readonly id: string;
  readonly variant: string;
  /** The code that runs it (or the ERD row when no code does). */
  readonly source: string;
  /** Whether the statement writes: it is rolled back, never skipped. */
  readonly write: boolean;
  readonly sql: (c: Ctx) => string;
}

const u = (id: string): string => `'${id}'::uuid`;
const text = (value: string): string => `'${value.replace(/'/g, "''")}'`;

const READABLE = (userId: string): string => `(
    EXISTS (SELECT 1 FROM organization_memberships ao
             WHERE ao.organization_id = w.organization_id AND ao.user_id = ${u(userId)}
               AND ao.status = 'ACTIVE' AND ao.role = 'OWNER')
    OR EXISTS (SELECT 1 FROM workspace_memberships wm
                 JOIN organization_memberships om ON om.id = wm.organization_membership_id
                WHERE wm.workspace_id = w.id AND wm.user_id = ${u(userId)}
                  AND wm.status = 'ACTIVE' AND om.status = 'ACTIVE'))`;

/** Q-01 to Q-18 in ERD order. Several ERD rows have more than one caller: one variant each. */
export const SHAPES: readonly Shape[] = [
  {
    id: 'Q-01',
    variant: 'organization episode',
    source: 'organizations/access.ts currentOrganizationEpisode',
    write: false,
    sql: (c) => `SELECT id, role::text AS role, status::text AS status, joined_at, deactivated_at
      FROM organization_memberships
     WHERE organization_id = ${u(c.organizationId)} AND user_id = ${u(c.memberId)} AND status <> 'ENDED'`,
  },
  {
    id: 'Q-01',
    variant: 'workspace episode',
    source: 'organizations/access.ts currentWorkspaceEpisode',
    write: false,
    sql: (
      c,
    ) => `SELECT w.id, w.role::text AS role, w.status::text AS status, o.status::text AS org_status
      FROM workspace_memberships w
      JOIN organization_memberships o ON o.id = w.organization_membership_id
     WHERE w.workspace_id = ${u(c.workspaceId)} AND w.user_id = ${u(c.memberId)} AND w.status <> 'ENDED'`,
  },
  {
    id: 'Q-02',
    variant: 'last owner',
    source: 'organizations/access.ts refuseLastOwner',
    write: false,
    sql: (c) => `SELECT 'organization' AS scope
      FROM organization_memberships m
     WHERE m.organization_id = ${u(c.organizationId)} AND m.user_id = ${u(c.ownerId)}
       AND m.status = 'ACTIVE' AND m.role = 'OWNER'
       AND NOT EXISTS (
         SELECT 1 FROM organization_memberships o
          WHERE o.organization_id = m.organization_id AND o.user_id <> m.user_id
            AND o.status = 'ACTIVE' AND o.role = 'OWNER')
    UNION ALL
    SELECT 'workspace' AS scope
      FROM workspace_memberships w
      JOIN organization_memberships om ON om.id = w.organization_membership_id
      JOIN workspaces s ON s.id = w.workspace_id
     WHERE w.organization_id = ${u(c.organizationId)} AND w.user_id = ${u(c.ownerId)}
       AND w.status = 'ACTIVE' AND w.role = 'OWNER' AND om.status = 'ACTIVE' AND s.status = 'ACTIVE'
       AND NOT EXISTS (
         SELECT 1 FROM workspace_memberships x
           JOIN organization_memberships xo ON xo.id = x.organization_membership_id
          WHERE x.workspace_id = w.workspace_id AND x.user_id <> w.user_id
            AND x.status = 'ACTIVE' AND x.role = 'OWNER' AND xo.status = 'ACTIVE')
     LIMIT 1`,
  },
  {
    id: 'Q-03',
    variant: 'board summary cards',
    source: 'workspaces/board-summary.service.ts read (the cards query)',
    write: false,
    sql: (c) => `SELECT c.id, c.title, c.status::text AS status, c.priority::text AS priority,
               c.due_at, c.column_position, c.revision_requested, c.version, now() AS issued_at,
               COALESCE((SELECT max(ch.sequence) FROM card_changes ch WHERE ch.card_id = c.id), 0) AS last_seq,
               (SELECT jsonb_build_object('caseId', d.id, 'origin', d.origin)
                  FROM dispute_cases d WHERE d.card_id = c.id AND d.status = 'OPEN') AS open_case,
               created.persisted_at AS created_at,
               oc.id AS outcome_change_id, oc.finality::text AS outcome_finality,
               oc.change_type::text AS outcome_change_type, oc.dispute_closes_at AS outcome_closes_at,
               a.id AS assignee_id, a.name AS assignee_name, r.id AS reviewer_id, r.name AS reviewer_name
          FROM cards c
          JOIN card_changes created ON created.card_id = c.id AND created.change_type = 'CREATED'
          LEFT JOIN card_changes oc ON oc.id = c.outcome_change_id AND c.status IN ('DONE', 'CANCELLED')
          JOIN users a ON a.id = c.assignee_user_id
          LEFT JOIN users r ON r.id = c.reviewer_user_id
         WHERE c.board_id = ${u(c.boardId)}
         ORDER BY c.column_position, c.id`,
  },
  {
    id: 'Q-04',
    variant: 'pending deletions of a board',
    source: 'workspaces/board-summary.service.ts read (the deletion query)',
    write: false,
    sql: (c) => `SELECT dr.card_id, dr.status::text AS deletion_status, dc.dispute_closes_at
      FROM card_deletion_requests dr
      JOIN card_changes dc ON dc.id = dr.change_id
      JOIN cards c ON c.id = dr.card_id
     WHERE c.board_id = ${u(c.boardId)} AND dr.status IN ('PENDING', 'PURGE_AUTHORIZED')`,
  },
  {
    id: 'Q-04',
    variant: 'open case of a batch of cards (ERD form)',
    source: 'ERD §5.4 Q-04 (the code reads the open case as a subselect of the cards query)',
    write: false,
    sql: (c) => `SELECT card_id, id FROM dispute_cases
     WHERE card_id = ANY(ARRAY[${c.cardIds.map(u).join(', ')}]) AND status = 'OPEN'`,
  },
  {
    id: 'Q-05',
    variant: 'effective members of the workspace',
    source: 'cards/card-policy.ts effectiveMembers',
    write: false,
    sql: (c) => `SELECT w.user_id, w.role::text AS role, w.reviewer_eligible
      FROM workspace_memberships w
      JOIN organization_memberships o ON o.id = w.organization_membership_id
     WHERE w.workspace_id = ${u(c.workspaceId)} AND w.status = 'ACTIVE' AND o.status = 'ACTIVE'`,
  },
  {
    id: 'Q-05',
    variant: 'cards held by a user',
    source: 'ERD §5.4 Q-05 (cards of one assignee or reviewer)',
    write: false,
    sql: (c) => `SELECT id FROM cards
     WHERE assignee_user_id = ${u(c.memberId)} OR reviewer_user_id = ${u(c.memberId)}`,
  },
  {
    id: 'Q-06',
    variant: 'card history page of 100',
    source: 'cards/card-history.service.ts page',
    write: false,
    sql: (c) => `SELECT ch.id, ch.sequence, ch.change_type::text AS change_type,
               jsonb_build_object('id', actor.id, 'name', actor.name) AS actor,
               ch.from_status::text AS from_status, ch.to_status::text AS to_status,
               ch.work_summary, ch.reason,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                  'field', f.field, 'before', f.before_value,
                                  'after', f.after_value) ORDER BY f.field)
                           FROM card_field_changes f WHERE f.change_id = ch.id), '[]'::jsonb) AS fields,
               COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                  'role', a.role,
                                  'previous', CASE WHEN p.id IS NULL THEN NULL
                                              ELSE jsonb_build_object('id', p.id, 'name', p.name) END,
                                  'next', jsonb_build_object('id', n.id, 'name', n.name),
                                  'reason', a.reason) ORDER BY a.role)
                           FROM card_assignment_changes a
                           JOIN users n ON n.id = a.new_user_id
                           LEFT JOIN users p ON p.id = a.previous_user_id
                          WHERE a.change_id = ch.id), '[]'::jsonb) AS assignments,
               CASE WHEN ch.comment_id IS NULL THEN NULL
                    ELSE jsonb_build_object('id', ch.comment_id, 'versionNo', cv.version_no) END AS comment,
               CASE WHEN file.id IS NULL THEN NULL
                    ELSE jsonb_build_object('id', file.id, 'filename', file.original_filename,
                                            'sizeBytes', file.size_bytes,
                                            'contentType', file.content_type,
                                            'state', file.state) END AS attachment,
               ch.persisted_at, ch.dispute_closes_at, ch.finality::text AS finality
          FROM card_changes ch
          JOIN users actor ON actor.id = ch.actor_user_id
          LEFT JOIN comment_versions cv ON cv.id = ch.comment_version_id
          LEFT JOIN attachments file ON file.id = ch.attachment_id
         WHERE ch.card_id = ${u(c.cardId)} AND ch.sequence > 0
         ORDER BY ch.sequence
         LIMIT 101`,
  },
  {
    id: 'Q-07',
    variant: 'cards blocking an archive',
    source: 'workspaces/boards.service.ts cardsBlockingArchive',
    write: false,
    sql: (c) => `SELECT count(*)::integer AS blocking
      FROM cards c
      LEFT JOIN card_changes oc ON oc.id = c.outcome_change_id
     WHERE c.board_id = ${u(c.boardId)}
       AND (oc.id IS NULL
            OR NOT (oc.finality IN ('FINAL', 'RESOLVED') OR oc.change_type = 'RESOLUTION_APPLIED')
            OR EXISTS (SELECT 1 FROM dispute_cases d WHERE d.card_id = c.id AND d.status = 'OPEN')
            OR EXISTS (SELECT 1 FROM card_deletion_requests r
                        WHERE r.card_id = c.id AND r.status IN ('PENDING', 'PURGE_AUTHORIZED')))`,
  },
  {
    id: 'Q-08',
    variant: 'comment page of 100',
    source: 'discussion/comments.service.ts (first page, no cursor)',
    write: false,
    sql: (c) => `SELECT c.id, jsonb_build_object('id', u.id, 'name', u.name) AS author,
               c.created_at, c.current_version_no, v.created_at AS version_created_at, c.deleted_at, v.body
          FROM comments c
          JOIN users u ON u.id = c.author_user_id
          JOIN comment_versions v ON v.comment_id = c.id AND v.version_no = c.current_version_no
         WHERE c.card_id = ${u(c.cardId)}
         ORDER BY c.created_at, c.id
         LIMIT 101`,
  },
  {
    id: 'Q-09',
    variant: 'inbox page of 50',
    source: 'notifications/notifications.service.ts page',
    write: false,
    sql: (c) => `SELECT n.id, n.event_type::text AS event_type, n.created_at, n.read_at,
               CASE WHEN a.id IS NULL THEN NULL ELSE jsonb_build_object('id', a.id, 'name', a.name) END AS actor,
               jsonb_build_object('id', c.id, 'title', c.title, 'boardId', c.board_id,
                                  'workspaceId', c.workspace_id) AS card,
               n.card_change_id, ch.dispute_closes_at
          FROM notifications n
          JOIN cards c ON c.id = n.card_id
          JOIN workspaces w ON w.id = c.workspace_id
          LEFT JOIN users a ON a.id = n.actor_user_id
          LEFT JOIN card_changes ch ON ch.id = n.card_change_id
         WHERE n.recipient_user_id = ${u(c.memberId)} AND ${READABLE(c.memberId)}
         ORDER BY n.created_at DESC, n.id DESC
         LIMIT 51`,
  },
  {
    id: 'Q-09',
    variant: 'unread badge',
    source: 'notifications/notifications.service.ts unreadCount',
    write: false,
    sql: (c) => `SELECT count(*)::int AS unread_count
        FROM notifications n
        JOIN cards c ON c.id = n.card_id
        JOIN workspaces w ON w.id = c.workspace_id
       WHERE n.recipient_user_id = ${u(c.memberId)} AND n.read_at IS NULL AND ${READABLE(c.memberId)}`,
  },
  {
    id: 'Q-10',
    variant: 'unverified anchors',
    source: 'restore/snapshot-anchors.ts applySnapshotRule',
    write: false,
    sql: () => `SELECT DISTINCT c.id AS card_id, c.board_id
          FROM card_changes ch JOIN cards c ON c.id = ch.card_id
         WHERE NOT ch.anchor_verified AND ch.dispute_closes_at IS NOT NULL`,
  },
  {
    id: 'Q-11',
    variant: 'elapsed windows of open changes',
    source: 'ERD §5.4 Q-11 (no scan in the code: the finalizer runs by job)',
    write: false,
    sql: () => `SELECT id, card_id FROM card_changes
     WHERE finality = 'OPEN' AND dispute_closes_at <= now() ORDER BY dispute_closes_at LIMIT 100`,
  },
  {
    id: 'Q-12',
    variant: 'removed file of a change',
    source: 'jobs/finalize-change-window.handler.ts (ATTACHMENT_REMOVED)',
    write: false,
    sql: (c) => `SELECT a.id FROM attachments a
     WHERE a.removed_change_id = ${u(c.changeId)} AND a.state = 'REMOVED'
       AND NOT EXISTS (SELECT 1 FROM dispute_cases d WHERE d.card_id = a.card_id AND d.status = 'OPEN')`,
  },
  {
    id: 'Q-12',
    variant: 'removed files of a card',
    source: 'disputes/resolution.service.ts (case closing)',
    write: false,
    sql: (c) => `SELECT a.id FROM attachments a JOIN card_changes ch ON ch.id = a.removed_change_id
     WHERE a.card_id = ${u(c.cardId)} AND a.state = 'REMOVED'
       AND ch.finality IN ('FINAL', 'RESOLVED', 'NOT_APPLICABLE')`,
  },
  {
    id: 'Q-13',
    variant: 'active files of a card',
    source: 'cards/card-reads.service.ts (the attachment list)',
    write: false,
    sql: (c) => `SELECT a.id, a.original_filename AS filename, a.size_bytes::integer AS size_bytes,
               a.content_type, jsonb_build_object('id', u.id, 'name', u.name) AS uploader,
               added.persisted_at AS uploaded_at
          FROM attachments a
          JOIN card_changes added ON added.id = a.added_change_id
          JOIN users u ON u.id = added.actor_user_id
         WHERE a.card_id = ${u(c.cardId)} AND a.state = 'ACTIVE'
         ORDER BY added.sequence`,
  },
  {
    id: 'Q-14',
    variant: 'job claim (UPDATE, rolled back)',
    source: 'jobs/job-runner.ts claim; all job types, batch 10, lease 60 s',
    write: true,
    sql: () => `WITH expired AS (
          SELECT id, attempts >= max_attempts AS exhausted FROM jobs
           WHERE status = 'RUNNING' AND lease_expires_at <= now()
             AND type = ANY(enum_range(NULL::job_type))
           ORDER BY lease_expires_at, id LIMIT 10 FOR UPDATE SKIP LOCKED
        ), due AS (
          SELECT id, false AS exhausted FROM jobs
           WHERE status IN ('PENDING', 'FAILED_RETRYABLE') AND run_after <= now()
             AND type = ANY(enum_range(NULL::job_type))
           ORDER BY run_after, id LIMIT 10 - (SELECT count(*) FROM expired) FOR UPDATE SKIP LOCKED
        ), picked AS (
          SELECT id, exhausted FROM expired UNION ALL SELECT id, exhausted FROM due
        )
        UPDATE jobs j
           SET status = (CASE WHEN p.exhausted THEN 'DEAD' ELSE 'RUNNING' END)::job_status,
               attempts = j.attempts + CASE WHEN p.exhausted THEN 0 ELSE 1 END,
               lease_generation = j.lease_generation + 1,
               lease_owner = CASE WHEN p.exhausted THEN NULL ELSE 'explain' END,
               lease_expires_at = CASE WHEN p.exhausted THEN NULL ELSE now() + 60 * interval '1 second' END,
               completed_at = CASE WHEN p.exhausted THEN now() END
          FROM picked p WHERE j.id = p.id
        RETURNING j.id, j.type, j.payload, j.status, j.attempts`,
  },
  {
    id: 'Q-15',
    variant: 'receipts past retention',
    source: 'retention/retention-sweeps.ts (the receipts sweep, 7 days and the ID horizon)',
    write: false,
    sql: () => `SELECT id FROM operation_receipts
       WHERE created_at < now() - interval '7 days'
         AND uuid_extract_timestamp(id) < now() - interval '8 days'
       LIMIT 500`,
  },
  {
    id: 'Q-15',
    variant: 'receipts of a purged card (DELETE, rolled back)',
    source: 'jobs/purge-card.handler.ts purgeCardRows',
    write: true,
    sql: (c) => `DELETE FROM operation_receipts
     WHERE card_id = ${u(c.cardId)} OR (target_type = 'card' AND target_id = ${u(c.cardId)})`,
  },
  {
    id: 'Q-15',
    variant: 'jobs of a purged card (DELETE, rolled back)',
    source: 'jobs/purge-card.handler.ts purgeCardRows',
    write: true,
    sql: (c) =>
      `DELETE FROM jobs WHERE payload ->> 'cardId' = '${c.cardId}' AND id IS DISTINCT FROM NULL::uuid`,
  },
  {
    id: 'Q-16',
    variant: 'pending invitations of an email',
    source:
      'ERD §5.4 Q-16 (the sign-in lookup); the list queries of organizations/invitations.service.ts filter by scope',
    write: false,
    sql: (c) => `SELECT i.id FROM invitations i
     WHERE i.email = ${text(c.memberEmail)} AND i.status = 'PENDING' AND i.expires_at > now()`,
  },
  {
    id: 'Q-17',
    variant: 'deletion records page of 50',
    source: 'workspaces/deletion-records.service.ts page',
    write: false,
    sql: (
      c,
    ) => `SELECT x.card_id, jsonb_build_object('userId', u.id, 'name', u.name) AS deleted_by, x.deleted_at
          FROM card_deletion_records x
          JOIN users u ON u.id = x.deleted_by_user_id
         WHERE x.workspace_id = ${u(c.workspaceId)} AND TRUE
         ORDER BY x.deleted_at DESC, x.card_id DESC
         LIMIT 51`,
  },
  {
    id: 'Q-18',
    variant: 'latest ended organization episode',
    source: 'organizations/access.ts refuseReadmission',
    write: false,
    sql: (c) => `SELECT end_reason::text AS end_reason FROM organization_memberships
     WHERE organization_id = ${u(c.organizationId)} AND user_id = ${u(c.memberId)} AND status = 'ENDED'
     ORDER BY ended_at DESC, id DESC LIMIT 1`,
  },
];

/** The script one psql session runs for a shape: the statement is rolled back whatever it does. */
export function wrapExplain(sql: string): string {
  return `BEGIN;\nEXPLAIN (ANALYZE, BUFFERS) ${sql.trim().replace(/;+\s*$/, '')};\nROLLBACK;\n`;
}

const KEEP_LITERAL =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Z][A-Z_]*|\d{4}-\d\d-\d\d[ T0-9:.+\-Z]*)$/;

/** Replaces every quoted literal that is not an ID, an enum code or a time with `'?'`. */
export function maskLiterals(plan: string): string {
  return plan.replace(/'((?:[^']|'')*)'/g, (whole, body: string) =>
    KEEP_LITERAL.test(body) ? whole : "'?'",
  );
}

export interface Timing {
  readonly executionMs: number;
  readonly planningMs: number;
}

/** The two times of an EXPLAIN ANALYZE output; a missing line is an error, never a zero. */
export function parseTiming(output: string): Timing {
  const execution = /Execution Time: ([0-9.]+) ms/.exec(output);
  const planning = /Planning Time: ([0-9.]+) ms/.exec(output);
  if (execution?.[1] === undefined || planning?.[1] === undefined) {
    throw new Error('The output has no Planning Time or Execution Time line.');
  }
  return { executionMs: Number(execution[1]), planningMs: Number(planning[1]) };
}

/** The tables the plan reads with a sequential scan, once each. */
export function seqScanTables(plan: string): string[] {
  const tables = new Set<string>();
  for (const match of plan.matchAll(/Seq Scan on ([a-z_]+)/g)) tables.add(match[1] ?? '');
  return [...tables];
}

export interface RunSummary {
  readonly min: number;
  readonly median: number;
  readonly max: number;
}

/** Minimum, median (the upper middle of an even count) and maximum of the execution times. */
export function summarizeRuns(times: readonly number[]): RunSummary {
  if (times.length === 0) throw new Error('No run to summarize.');
  const sorted = [...times].sort((a, b) => a - b);
  return {
    min: sorted[0] ?? 0,
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    max: sorted.at(-1) ?? 0,
  };
}

/** Runs a script on the load stack's PostgreSQL, one psql session, and returns its stdout. */
function psql(project: string, script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      [
        'exec',
        '-i',
        `${project}-postgres-1`,
        'psql',
        '-U',
        'workaholyx',
        '-d',
        'workaholyx',
        '-X',
        '-A',
        '-t',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`psql exited ${String(code)}: ${err.trim().slice(0, 400)}`));
    });
    child.stdin.end(script);
  });
}

async function count(project: string, table: string): Promise<number> {
  if (!/^[a-z_]+$/.test(table)) throw new Error('Not a table name.');
  return Number((await psql(project, `SELECT count(*) FROM ${table};`)).trim());
}

async function context(project: string, state: DatasetState): Promise<Ctx> {
  const owner = state.users[0];
  const member = state.users[10];
  const card = state.cards[0];
  if (owner === undefined || member === undefined || card === undefined) {
    throw new Error('The state file has no owner, member or card.');
  }
  const changeId = (
    await psql(
      project,
      `SELECT id FROM card_changes WHERE card_id = '${card.id}' ORDER BY sequence LIMIT 1;`,
    )
  ).trim();
  return {
    organizationId: state.organizationId,
    workspaceId: state.workspaceId,
    boardId: state.boardId,
    ownerId: owner.userId,
    memberId: member.userId,
    memberEmail: member.email,
    cardId: card.id,
    cardIds: state.cards.map((c) => c.id),
    changeId,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? undefined : args[at + 1];
  };
  const label = flag('label');
  if (label === undefined) throw new Error('usage: explain.ts --label <label> [--runs 5]');
  const runs = Number(flag('runs') ?? 5);
  const project = flag('project') ?? 'workaholyx-load';
  const state = await loadLocalState(label);
  const ctx = await context(project, state);
  const before = {
    jobs: await count(project, 'jobs'),
    receipts: await count(project, 'operation_receipts'),
  };
  const shapes: unknown[] = [];
  const seqTables = new Set<string>();
  for (const shape of SHAPES) {
    const times: number[] = [];
    const planning: number[] = [];
    let plan = '';
    for (let i = 0; i < runs; i += 1) {
      const output = await psql(project, wrapExplain(shape.sql(ctx)));
      const timing = parseTiming(output);
      times.push(timing.executionMs);
      planning.push(timing.planningMs);
      plan = output
        .split('\n')
        .filter((line) => line !== 'BEGIN' && line !== 'ROLLBACK' && line !== '')
        .join('\n');
    }
    const seq = seqScanTables(plan);
    for (const table of seq) seqTables.add(table);
    shapes.push({
      id: shape.id,
      variant: shape.variant,
      source: shape.source,
      write: shape.write,
      runs,
      executionMs: summarizeRuns(times),
      planningMs: summarizeRuns(planning),
      seqScans: seq,
      plan: maskLiterals(plan),
    });
  }
  // A table the planner has no statistics for is planned on a default guess: say which ones.
  const tableRows: Record<string, { rows: number; analyzed: boolean }> = {};
  for (const table of [...seqTables].sort()) {
    const analyzed = await psql(
      project,
      `SELECT (last_analyze IS NOT NULL OR last_autoanalyze IS NOT NULL) FROM pg_stat_user_tables WHERE relname = '${table}';`,
    );
    tableRows[table] = { rows: await count(project, table), analyzed: analyzed.trim() === 't' };
  }
  const after = {
    jobs: await count(project, 'jobs'),
    receipts: await count(project, 'operation_receipts'),
  };
  process.stdout.write(
    `${JSON.stringify({ label, project, runs, rowCountsBefore: before, rowCountsAfter: after, unchanged: before.jobs === after.jobs && before.receipts === after.receipts, tableRows, shapes }, null, 2)}\n`,
  );
}

if (process.argv[1]?.endsWith('explain.ts') === true) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
