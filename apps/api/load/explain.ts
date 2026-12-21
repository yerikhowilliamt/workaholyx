// The plans of the 18 query shapes of ERD §5.4 on the V-13 dataset (ERD §5.4: every index is
// validated with EXPLAIN (ANALYZE, BUFFERS) on it). Each shape is the SQL of the code that runs
// it, with the dataset's IDs and the code's own limits and horizons written in as literals: the pg adapter sends an unnamed statement, so PostgreSQL plans it for
// the values it holds, which is what this does too. A shape with no caller in the code is written
// from the ERD and says so in its `source`.
//
//   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON load/explain.ts --label <label> [--runs 5]
//   (from apps/api, like the probes: it adds no script to package.json)
//
// Every statement runs inside BEGIN ... ROLLBACK, because ANALYZE executes it: a shape that writes
// (the job claim, the deletes, the invitations Q-16 inserts to have rows to find) leaves nothing
// behind, and the report counts the rows of `jobs`, `operation_receipts` and `invitations` before
// and after to show it. Text of the dataset (an email) is
// masked in the printed plans; IDs, enum codes and times are kept. It refuses an API address that
// is not on this machine, any Compose project but the load stack's, and a Docker client that
// points at another host.
import { spawn } from 'node:child_process';
import { type DatasetState } from './dataset.ts';
import { assertLocalDocker, LOAD_PROJECT, loadLocalState } from './probes.ts';

/** The code's own values, so the plans are of its statements (explain.spec.ts ties them to it). */
export const CODE_VALUES = Object.freeze({
  historyPage: 25,
  claimBatch: 5,
  leaseSeconds: 60,
  receiptRetentionSeconds: 7 * 86_400,
  receiptIdHorizonSeconds: 25 * 3_600,
  sweepBatch: 1_000,
  succeededJobSeconds: 7 * 86_400,
});

const AGO = (seconds: number): string => `now() - ${String(seconds)} * interval '1 second'`;

/** What a shape needs from the dataset: its IDs. */
export interface Ctx {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly boardId: string;
  readonly ownerId: string;
  readonly memberId: string;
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
  /** Statements run first in the same transaction, to give the statement rows to find. */
  readonly prepare?: (c: Ctx) => string;
  readonly sql: (c: Ctx) => string;
}

const u = (id: string): string => `'${id}'::uuid`;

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
    variant: 'card history page of 25',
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
         LIMIT ${String(CODE_VALUES.historyPage + 1)}`,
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
    source: 'jobs/job-runner.ts claim; all job types, batch 5, lease 60 s',
    write: true,
    sql: () => `WITH expired AS (
          SELECT id, attempts >= max_attempts AS exhausted FROM jobs
           WHERE status = 'RUNNING' AND lease_expires_at <= now()
             AND type = ANY(enum_range(NULL::job_type))
           ORDER BY lease_expires_at, id LIMIT ${String(CODE_VALUES.claimBatch)} FOR UPDATE SKIP LOCKED
        ), due AS (
          SELECT id, false AS exhausted FROM jobs
           WHERE status IN ('PENDING', 'FAILED_RETRYABLE') AND run_after <= now()
             AND type = ANY(enum_range(NULL::job_type))
           ORDER BY run_after, id LIMIT ${String(CODE_VALUES.claimBatch)} - (SELECT count(*) FROM expired) FOR UPDATE SKIP LOCKED
        ), picked AS (
          SELECT id, exhausted FROM expired UNION ALL SELECT id, exhausted FROM due
        )
        UPDATE jobs j
           SET status = (CASE WHEN p.exhausted THEN 'DEAD' ELSE 'RUNNING' END)::job_status,
               attempts = j.attempts + CASE WHEN p.exhausted THEN 0 ELSE 1 END,
               lease_generation = j.lease_generation + 1,
               lease_owner = CASE WHEN p.exhausted THEN NULL ELSE 'explain' END,
               lease_expires_at = CASE WHEN p.exhausted THEN NULL
                 ELSE now() + ${String(CODE_VALUES.leaseSeconds)} * interval '1 second' END,
               last_error = CASE WHEN p.exhausted THEN 'LEASE_EXPIRED' ELSE j.last_error END,
               completed_at = CASE WHEN p.exhausted THEN now() END
          FROM picked p WHERE j.id = p.id
        RETURNING j.id, j.type, j.payload, j.status, j.attempts,
                  j.max_attempts AS "maxAttempts", j.lease_generation AS "leaseGeneration"`,
  },
  {
    id: 'Q-15',
    variant: 'receipts past retention (DELETE, rolled back)',
    source:
      'retention/retention-sweeps.ts sweepRetention receipts: retention 7 days, the ID horizon 24 hours plus the 1-hour margin, a batch of 1,000',
    write: true,
    sql: () => `DELETE FROM operation_receipts WHERE id IN (
      SELECT id FROM operation_receipts
       WHERE created_at < ${AGO(CODE_VALUES.receiptRetentionSeconds)}
         AND uuid_extract_timestamp(id) < ${AGO(CODE_VALUES.receiptIdHorizonSeconds)}
       LIMIT ${String(CODE_VALUES.sweepBatch)})`,
  },
  {
    id: 'Q-15',
    variant: 'succeeded jobs past retention (DELETE, rolled back)',
    source:
      'retention/retention-sweeps.ts sweepRetention jobs: succeeded jobs kept 7 days, a batch of 1,000',
    write: true,
    sql: () => `DELETE FROM jobs WHERE id IN (
      SELECT id FROM jobs
       WHERE status = 'SUCCEEDED' AND completed_at < ${AGO(CODE_VALUES.succeededJobSeconds)}
       LIMIT ${String(CODE_VALUES.sweepBatch)})`,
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
    variant: 'pending invitations of the caller (first page)',
    source:
      'organizations/invitations.service.ts listMine (ERD Q-16), without a cursor; 5,000 pending invitations of other addresses and 2 of the member are inserted in the transaction first and the table is analyzed there, because the dataset accepts every invitation',
    write: false,
    prepare: (c) => `INSERT INTO invitations (id, organization_id, workspace_id, email, role,
        inviter_user_id, token_verifier, token_key_version, status, expires_at, created_at)
      SELECT gen_random_uuid(), ${u(c.organizationId)}, NULL, ('other-' || n || '@load.invalid')::citext,
             'MEMBER', ${u(c.ownerId)}, decode(md5(n::text) || md5('v' || n), 'hex'), 1, 'PENDING',
             now() + interval '7 days', now()
        FROM generate_series(1, 5000) n;
      INSERT INTO invitations (id, organization_id, workspace_id, email, role,
        inviter_user_id, token_verifier, token_key_version, status, expires_at, created_at)
      SELECT gen_random_uuid(), ${u(c.organizationId)}, s.workspace_id,
             (SELECT email FROM users WHERE id = ${u(c.memberId)}), 'MEMBER', ${u(c.ownerId)},
             decode(md5('m' || s.k) || md5('w' || s.k), 'hex'), 1, 'PENDING',
             now() + interval '7 days', now()
        FROM (VALUES (1, NULL::uuid), (2, ${u(c.workspaceId)})) AS s(k, workspace_id);
      ANALYZE invitations;`,
    sql: (c) => `SELECT i.id, o.id AS "organizationId", o.name AS "organizationName",
             w.id AS "workspaceId", w.name AS "workspaceName", i.role::text AS role,
             i.expires_at AS "expiresAt", i.created_at AS "createdAt"
        FROM invitations i JOIN organizations o ON o.id = i.organization_id
        LEFT JOIN workspaces w ON w.id = i.workspace_id
       WHERE i.email = (SELECT email FROM users WHERE id = ${u(c.memberId)})
         AND i.status = 'PENDING' AND i.expires_at > now()
       ORDER BY i.created_at, i.id
       LIMIT 51`,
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
export function wrapExplain(sql: string, prepare?: string): string {
  const first = prepare === undefined ? '' : `${prepare.trim().replace(/;+\s*$/, '')};\n`;
  return `BEGIN;\n${first}EXPLAIN (ANALYZE, BUFFERS) ${sql.trim().replace(/;+\s*$/, '')};\nROLLBACK;\n`;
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
  const project = LOAD_PROJECT;
  await assertLocalDocker();
  const state = await loadLocalState(label);
  const ctx = await context(project, state);
  const before = {
    jobs: await count(project, 'jobs'),
    receipts: await count(project, 'operation_receipts'),
    invitations: await count(project, 'invitations'),
  };
  const shapes: unknown[] = [];
  const seqTables = new Set<string>();
  for (const shape of SHAPES) {
    const times: number[] = [];
    const planning: number[] = [];
    let plan = '';
    for (let i = 0; i < runs; i += 1) {
      const output = await psql(project, wrapExplain(shape.sql(ctx), shape.prepare?.(ctx)));
      const timing = parseTiming(output);
      times.push(timing.executionMs);
      planning.push(timing.planningMs);
      plan = output
        .split('\n')
        .filter((line) => !/^(BEGIN|ROLLBACK|ANALYZE|INSERT \d+ \d+|)$/.test(line))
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
    invitations: await count(project, 'invitations'),
  };
  process.stdout.write(
    `${JSON.stringify({ label, project, runs, rowCountsBefore: before, rowCountsAfter: after, unchanged: JSON.stringify(before) === JSON.stringify(after), tableRows, shapes }, null, 2)}\n`,
  );
}

if (process.argv[1]?.endsWith('explain.ts') === true) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
