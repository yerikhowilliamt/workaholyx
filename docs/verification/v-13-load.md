# V-13 load verification (Backend Gate, BG.8 and BG.9)

Evidence for System Design §9.2 V-13, PRD NFR-01 and AC-15, and for the index review of ERD §5.4 (every query Q-01 to Q-18 planned with `EXPLAIN (ANALYZE, BUFFERS)` on the V-13 dataset). It holds counts, times, sizes, IDs of the generated dataset and codes only: no title, comment, description, file name or email of the dataset. The tools that produced it are in `apps/api/load/`; how to run them is in `docs/guide.md`, section "Load test (V-13)".

**Result in one paragraph.** Two 15-minute runs with 15 simulated users on one board of 50 cards (run 1 and run 2): 489 and 484 summary-visible changes, 6,846 and 6,776 eligible deliveries, **0 never observed in both, every measured delivery visible within 2 seconds in both, a lower bound (section 3)** (p95 177 ms and 125 ms, maximum 1,226 ms and 682 ms). No refusal other than two expected `ORDER_STALE` answers of moves in each run. All 26 query shapes of Q-01 to Q-18 were planned on the dataset after run 2: median 0.02 to 0.53 ms, largest single run 0.95 ms; the ERD's index for Q-16 is chosen, every sequential scan is on a table of at most 1,136 rows and is explained in section 5, and no index change is proposed. The one growth question is the `jobs` table, whose two unindexed scans are cheap at 1,136 rows but follow a job rate of about 3,000 an hour at this load (section 5). A page of card history, at its former limit of 100 changes, was 6.0 MB to 12.0 MB; at the limit of 25 it is 1.5 MB to 3.0 MB, and 5 readers reading back to back took the API container to 347 MB of 403 MB. Four 10 MB upload bodies in flight are refused at the fifth and did not push the container over its limit, but the container's memory cannot tell the bodies from reclaimable memory (section 7). The measurement is a workstation approximation of the t4g.small, not a proof of its capacity (see "Limits").

## 1. Method (fixed before the run)

- **The method** is the one written in the guide before the run and not changed by this slice: the driver, the dataset builder and the measurement code are byte-for-byte those of commit `caf2d4f`, the head the run started from (`git diff` of the three files against it is empty). 15 users, each with its own session, client address and one Socket.IO connection on the board; 2 minutes of warm-up (not counted), 15 minutes measured, then a 10-second wait for the last observations.
- **Mix and rates per user** (open loop, jittered 20% from the seed): 1 workflow step and 1 comment a minute, 2 card reads a minute, 1 upload every 5 minutes (16 KiB to 511 KiB), 1 download every 2 minutes; each of the 5 owners also makes 3 metadata edits and 2 moves a minute. Only owners create, edit and move cards.
- **Dataset.** One organization, one workspace that requires review, one board, 15 users, 50 cards from the fixed seed. Built through the API on a fresh label; the plan hash `9452e8fb1ab463fd3b98b8025a50508c812db65d9d5b39b67a1355201f8f217b` and the read-back shape hash `da508e99626ea2553293d421b427b46ae52e216295978e315c525e87a33b6a97` are those of every earlier build of the same seed, and the read-back shape matched the plan.
- **The measure.** A change starts when its command's answer is read (after COMMIT) and ends when a board read of an observer completes and shows it (a card at or above the answered version, or a board revision at or above the answered one for a move). The writer is not an observer of its change. A change an observer never sees is a failure, not a late delivery. Pass rule: at least 95% of eligible deliveries within 2 seconds and none never observed.
- **Two runs.** Run 1 (label `v13`) used images built from commit `caf2d4f`. Run 2 (label `r2`, on a fresh database) used images built from the working tree on top of commit `bac3e04` that holds the page limit of 25 on the card history route (nothing else in `apps/api/src` differs), and the query shapes and probes of this document in their final form. Both used the same driver, the same dataset plan and the same method.
- **Samplers.** Every 5 seconds: the connections of `pg_stat_activity` by application, state and wait event, and `docker stats` of every container of the stack.

## 2. Environment

| Item | Value |
| --- | --- |
| Host | macOS on arm64, 8 CPUs, 8 GiB; the machine was in ordinary use (a browser and other tools open) |
| Docker VM | 8 CPUs, 4.1 GB |
| Load average at the start | run 1: 3.13, 4.04, 4.55 (1, 5, 15 minutes); run 2: 4.86, 4.31, 3.81 |
| Load average at the end | run 1: 3.45, 3.60, 3.97; run 2: 4.11, 4.43, 3.99 |
| Stack | `deploy/compose.yml` with the local and load overrides; Caddy, API, worker and PostgreSQL each `cpus: 2`, the memory limits of `compose.yml` (API 384 MiB, worker 256 MiB, PostgreSQL 512 MiB, Caddy 128 MiB) |
| PostgreSQL | 18.6, `max_connections` 100; the API's pool has 10 connections |
| Images | built locally: run 1 from commit `caf2d4f`, run 2 from the working tree on top of `bac3e04` (section 1) |
| Date, run 1 | 2026-12-21, 13:49 to 14:07 local time (1,030 s from start to report) |
| Date, run 2 | 2026-12-21, 15:03:53 to 15:21:06 local time (1,030 s) |
| Not modelled | CPU burst credits of the t4g.small; TLS; a browser; an unstable network |

The development stack (PostgreSQL, Redis, MinIO, Mailpit, all idle) was running next to the load stack, and the machine's load average was about 3 before the run started: figures are for a busy workstation, not a quiet one.

## 3. Result of the run

| Field | Run 1 | Run 2 |
| --- | --- | --- |
| Changes made and answered | 489 | 484 |
| Eligible deliveries | 6,846 | 6,776 |
| Never observed | **0** (every one of the 15 observers: 0, no socket disconnect, no revoked subscription, no board-read error, no read still running at the end) | **0** (the same for all 15 observers) |
| Within 2 seconds | **6,846 of 6,846 (ratio 1)**, of the lower-bound measure of section 1 | **6,776 of 6,776 (ratio 1)** |
| Latency from answer to the observer's board read that shows the change | p50 57.7 ms, p95 176.8 ms, maximum 1,225.8 ms | p50 53.6 ms, p95 124.8 ms, maximum 682.2 ms |
| Board read (every refetch) | p50 59.0 ms, p95 176.3 ms | p50 54.9 ms, p95 127.4 ms |
| Every successful driver action, all kinds (reads, comments, uploads, downloads, workflow steps, edits, moves), warm-up included, a workflow step or edit with the card read before it | p50 38.8 ms, p95 129.0 ms | p50 36.7 ms, p95 95.7 ms |

Requests of run 1 (counted over the whole run of 1,030 s: 2 minutes of warm-up, 15 minutes measured and the 10-second wait; the changes and every latency above are of the 15 measured minutes): 131 downloads, 509 reads, 170 moves (2 refused `ORDER_STALE`, the expected race of two owners moving the same card), 255 edits, 144 workflow steps (109 skipped because no card was in a status that user could advance at that moment), 255 comments, 35 uploads (16 skipped, the card was not in To Do or In Progress). No request failed. The method's estimate of about 8,400 eligible deliveries assumed every scheduled workflow step ran; the 109 skipped steps are why the run has 6,846. Run 2: 128 downloads, 511 reads, 169 moves (2 refused `ORDER_STALE`), 256 edits, 140 workflow steps (110 skipped), 250 comments, 37 uploads (14 skipped); no request failed.

**NFR-01 and AC-15.** The criterion is at least 95% within 2 seconds for 15 simultaneously active users: both runs measured 100% of their lower-bound measure, with a p95 of 177 ms and 125 ms, more than ten times inside the bound, and no change never observed. **Uncertainty.** One clock on one machine, so there is no clock alignment error. The clock starts when the driver reads the command's answer, so the time from COMMIT to that reading is not in the figure: the figure is a lower bound of the time from persistence to visibility, and the run does not measure that gap per change. The valid bound is arithmetic on the maximum: every measured latency is at most 1,226 ms (run 1) and 682 ms (run 2), so a delivery can have passed 2 seconds only if its own COMMIT-to-answer gap exceeded about 774 ms. The row "every successful driver action" above is no measure of that gap (it covers every kind of action, with the card read before a workflow step or an edit), and two p95 values cannot be added into a bound of a third. The figures include the driver's own scheduling. There are two runs on one machine, so the spread between runs is two points; the load average shows the machine was not idle in either. The pass does not depend on the second decimal. Recording each change's request start beside its answer time would give the gap itself and needs a change to the driver.

## 4. Resources during the run

| Measure | Run 1 | Run 2 |
| --- | --- | --- |
| API connections | at most 10 of the pool's 10 in use; all 10 in use in 5 of 206 samples (2.4%) | at most 10 of 10; all 10 in use in 3 of 206 samples |
| Worker connections | at most 3, 1 in use | at most 3, 1 in use |
| Lock waits | 0 of 206 snapshots | 0 of 206 snapshots |
| CPU, API | at most 118% of its 200% limit | at most 51% |
| CPU, total of caddy, api, worker and postgres | at most 148% of 200%; 0 samples above two cores | at most 79%; 0 samples above two cores |
| Memory, API | at most 340 MB of 402.7 MB (384 MiB), 84%; no out-of-memory kill, no restart | at most 309 MB, 77%; no out-of-memory kill, no restart |
| Memory, worker | at most 148 MB of 268 MB | at most 124 MB |
| Memory, PostgreSQL | at most 122 MB of 537 MB | at most 150 MB |
| Memory, Caddy | at most 41 MB of 134 MB | at most 23 MB |
| Transfers in flight | at most 2 downloads and 1 upload at once; at most 2 in total | at most 1 download and 1 upload; at most 1 in total |
| Backup | one `deploy/backup.sh` run at 13:59:02 (about 8 minutes into the measured time): exit 0 in 2 seconds, one dump of 342,334 bytes (mode 600) | one run at 15:14:04 (about 8 minutes into the measured time): exit 0 in 1 second, one dump of 343,990 bytes (mode 600) |

The API pool figure is a saturation proxy, not a wait time: a request that arrived in a sample with all 10 connections in use waited for a connection, and how long it waited is not measured (it needs instrumentation inside the API). The lock-wait figure is a set of snapshots every 5 seconds, not a continuous measure: none in 206 snapshots means lock waits were present in under about 1.5% of instants, not that none happened. The two runs differ in CPU by a factor of two for the same load and the same code path; the cause is not established (the host load average differs, and the development stack stood next to the load stack in both). Each backup ran with the AWS CLI replaced by the smoke test's shim that uploads to MinIO, with the key in the form `<startedAt>--<finishedAt>.dump`.

The backup interference is **not separated**: the driver reports one latency for the whole run, so there is no figure for the 2 seconds around the backup, and a dump of 0.3 MB says little about a dump of a real database. It shows that the script runs and finishes during the load; both runs, backup included, stayed at 0 never observed. Samples of this section cover the whole run (206 samples of 5 seconds, 1,030 s), warm-up included, where the latencies cover the 15 measured minutes.

**Board-lock serialization (System Design §4.8.3).** Summary-visible card writes on one board are serialized by its lock. Each run has 5 owners writing to the one board; neither caught a lock wait in 206 snapshots, and neither showed a tail in the writes' effect (p95 177 ms and 125 ms to visible, maximum 1,226 ms and 682 ms), but it does not measure the lock's wait time, so it shows that the serialization did not hurt the visibility criterion at this load, not how long a write waited.

## 5. Query plans, Q-01 to Q-18

How: `apps/api/load/explain.ts` holds each query as the SQL of the code that runs it (its source is in the file), with the dataset's IDs and the code's own batch sizes, lease and horizons written in as literals, because the pg adapter sends an unnamed statement and PostgreSQL plans it for the values it holds. Every statement ran 5 times, each inside `BEGIN ... ROLLBACK` in its own psql session (ANALYZE executes the statement, and the ROLLBACK is what leaves nothing: `jobs` had 1,136 rows, `operation_receipts` 1,081 and `invitations` 15 before and after, which shows the deletes and the inserts left nothing). The plans were taken after run 2, on the dataset the load had changed: `cards` 50 rows, `card_changes` 552, `comment_versions` 358, `card_assignment_changes` 100, `attachments` 49, `users` 16, `jobs` 1,136, `operation_receipts` 1,081, `invitations` 15. Q-10 and Q-11 have no caller on the request path; Q-10 is the restore step's scan and Q-11 is written from the ERD row. The dataset accepts every invitation, so Q-16's shape first inserts, inside its transaction, 5,000 pending invitations of other addresses and 2 of the member's and analyzes the table there, so the partial index it reads is not empty. Times in the table are execution time in ms (median of 5; largest of 5); planning time is a separate figure and was 0.2 to 1.7 ms.

| Query | Shape | Median | Max | Access paths in the plan |
| --- | --- | --- | --- | --- |
| Q-01 | organization episode | 0.06 | 0.08 | index organization_memberships_current_episode_key |
| Q-01 | workspace episode | 0.05 | 0.07 | index workspace_memberships_current_episode_key; index organization_memberships_id_organization_id_user_id_key |
| Q-02 | last owner | 0.10 | 0.15 | index organization_memberships_active_owner_organization_idx; index workspace_memberships_active_owner_workspace_idx; index organization_memberships_active_user_organization_idx; index workspaces_id_organization_id_key |
| Q-03 | board summary cards | 0.53 | 0.95 | index users_pkey; index dispute_cases_card_id_open_key; seq card_changes; seq cards |
| Q-04 | pending deletions of a board | 0.10 | 0.24 | index card_deletion_requests_card_id_active_key; seq card_changes; seq cards |
| Q-04 | open case of a batch of cards (ERD form) | 0.02 | 0.02 | index dispute_cases_card_id_open_key |
| Q-05 | effective members of the workspace | 0.11 | 0.20 | index workspace_memberships_active_user_workspace_idx; index organization_memberships_active_user_organization_idx |
| Q-05 | cards held by a user | 0.04 | 0.05 | seq cards |
| Q-06 | card history page of 100 (planned with `LIMIT 101` before the limit became 25; the shape now plans a page of 25, `LIMIT 26`, and these figures were not taken again) | 0.51 | 0.71 | index card_changes_card_id_sequence_key; index card_field_changes_pkey; index users_pkey; seq users; seq comment_versions; seq attachments; seq card_assignment_changes |
| Q-07 | cards blocking an archive | 0.22 | 0.46 | index dispute_cases_card_id_open_key; index card_deletion_requests_card_id_active_key; seq card_changes; seq cards |
| Q-08 | comment page of 100 | 0.21 | 0.26 | index comments_card_id_created_at_id_idx; seq users; seq comment_versions |
| Q-09 | inbox page of 50 | 0.42 | 0.64 | index notifications_recipient_user_id_created_at_id_idx; index workspaces_id_organization_id_key; index organization_memberships_active_owner_organization_idx; index workspace_memberships_active_user_workspace_idx; index organization_memberships_active_user_organization_idx; seq card_changes; seq cards; seq users |
| Q-09 | unread badge | 0.22 | 0.27 | index notifications_recipient_unread_idx; index workspaces_id_organization_id_key; index organization_memberships_active_owner_organization_idx; index workspace_memberships_active_user_workspace_idx; index organization_memberships_active_user_organization_idx; seq cards |
| Q-10 | unverified anchors | 0.15 | 0.22 | index card_changes_anchor_backlog_idx; seq cards |
| Q-11 | elapsed windows of open changes | 0.03 | 0.06 | index card_changes_open_dispute_closes_at_idx |
| Q-12 | removed file of a change | 0.04 | 0.07 | index attachments_removed_change_id_removed_idx; index dispute_cases_card_id_open_key |
| Q-12 | removed files of a card | 0.03 | 0.04 | index attachments_card_id_removed_idx; index card_changes_pkey |
| Q-13 | active files of a card | 0.12 | 0.17 | index attachments_card_id_active_idx; index card_changes_pkey; index users_pkey |
| Q-14 | job claim (UPDATE, rolled back) | 0.33 | 0.60 | index jobs_run_after_claimable_idx; seq jobs |
| Q-15 | receipts past retention (DELETE, rolled back) | 0.07 | 0.11 | index operation_receipts_created_at_idx; index operation_receipts_pkey |
| Q-15 | succeeded jobs past retention (DELETE, rolled back) | 0.23 | 0.25 | index jobs_pkey; seq jobs |
| Q-15 | receipts of a purged card (DELETE, rolled back) | 0.27 | 0.79 | seq operation_receipts |
| Q-15 | jobs of a purged card (DELETE, rolled back) | 0.14 | 0.25 | index jobs_payload_card_id_idx |
| Q-16 | pending invitations of the caller (first page) | 0.12 | 0.16 | index users_pkey; index invitations_email_pending_idx; index organizations_pkey; index workspaces_id_organization_id_key |
| Q-17 | deletion records page of 50 | 0.08 | 0.18 | index card_deletion_records_workspace_id_deleted_at_idx; seq users |
| Q-18 | latest ended organization episode | 0.04 | 0.07 | index organization_memberships_ended_latest_idx |

Run 1 planned the same dataset with three earlier shapes: the job claim with a batch of 10, the receipts sweep as a plain select over an 8-day horizon, and Q-16 as a lookup by a literal address on the empty partial indexes. Those plans and their times (median 0.72 ms, 0.04 ms and 2.13 ms; largest single run 7.9 ms) are replaced by the table above, which uses the code's own statements. For the other shapes the run 1 plans chose the same access paths, except that the inbox page now reads `users` sequentially (the table was never analyzed, 16 rows).

**Sequential scans, and why none is proposed as an index change.** Every sequential scan is on a table of at most 1,136 rows: `cards` (50), `users` (16), `attachments` (49), `card_assignment_changes` (100), `comment_versions` (358), `card_changes` (552), `jobs` (1,136), `operation_receipts` (1,081). At that size PostgreSQL reads the table in a few buffers and an index lookup costs more; the ERD says the same of tens of cards per board (§5.4). `users` and `attachments` had never been analyzed when the plans were taken (no statistics, default row estimates); every other table had. Q-16 reads `invitations_email_pending_idx`, the index the ERD names for it, and takes 0.12 ms median with two matching rows among 5,002 pending ones. The two tables that matter for growth:

- **`jobs`: two full scans, one every second.** The job claim's `expired` arm (leases that ran out) scans the table in full on every worker poll (`idlePollMs` is 1 second): about 0.2 ms of the 0.33 ms median at 1,136 rows; its `due` arm uses `jobs_run_after_claimable_idx`. The retention sweep of succeeded jobs (every 5 minutes, a batch of 1,000) also scans it in full: 0.23 ms median, and it was not planned by run 1. Run 2 created 867 jobs in the 17.3 minutes of the run (about 50 a minute, about 3,000 an hour), 584 of the 1,136 rows were `SUCCEEDED`, and succeeded jobs are kept 7 days (ERD §5.5). If the run's rate lasted for a week the table would hold about 500,000 rows and, scaling the scan linearly, a claim would cost about 90 ms every second: an extrapolation, not a measurement, from a rate that is a peak for 15 simultaneously active users. At the measured size an index is not justified; the growth is a question for the project owner, who records it as a tracked item with a trigger (20,000 rows in `jobs`, or a claim median above 5 ms) instead of a migration now. A partial index on the lease expiry of running jobs would serve the claim; any index is a migration and a separate step.
- **`operation_receipts`, receipts of a purged card.** The `OR` between `card_id` and the unindexed `(target_type, target_id)` makes the delete scan the table (1,081 rows, 0.27 ms median). It runs once per card purge, and receipts live 7 days, so the table is bounded.

Q-03, the board summary, is 0.53 ms median for 50 cards, 0.95 ms at the largest. Q-17, Q-18 and the other queries on tables the dataset leaves empty (no pending deletion, no deletion record, no ended episode, no removed file, no unverified anchor) plan correctly but say nothing about size: their plan on an empty table does not represent a populated one.

**Proposed index changes: none.** No migration is needed.

## 6. Card history read

The route `GET /cards/:cardId/changes` has no rate limit; one description edit stores the text before and after, each up to 10,000 code points. The probe (`apps/api/load/probes.ts history`, run after the load on the same stack) made 100 description edits of exactly 10,000 code points on one card per kind, then read the card's largest page 20 times while a second loop timed `GET /health/live` every 25 ms. After that it ran 3 and then 5 readers reading that page back to back for 10 seconds each, sampling the API container's memory throughout (about one sample every 1.7 seconds, so a peak shorter than that can be missed).

**Before the limit (run 1, a page of up to 100 changes):**

| Kind of text | One description as JSON | Largest page | Read time min / median / max | Slowest health check meanwhile | API memory before / after |
| --- | --- | --- | --- | --- | --- |
| 3 bytes a character (U+20AC), 100 edits | 29,994 bytes | 100 changes, 6,043,237 bytes (6.0 MB) | 84 / 109 / 167 ms | 47 ms | 342 MB / 350 MB |
| a control character (U+0001, 6 bytes as a JSON escape), 100 edits | 59,982 bytes | 100 changes, 12,040,837 bytes (12.0 MB) | 285 / 312 / 429 ms | 62 ms | 353 MB / 291 MB |

A page of 100 changes was 6 to 12 MB at the largest text sizes. The contract does not reject the control character; it is the worst case the schema allows.

**After the limit (run 2: the route takes `limit` 1 to 25, default 25, a page of up to 25 changes):**

| Kind of text | Largest page | Read time min / median / max | Slowest health check meanwhile | API memory before / after |
| --- | --- | --- | --- | --- |
| 3 bytes a character, 100 edits | 25 changes, 1,510,911 bytes (1.5 MB) | 24 / 35 / 76 ms | 42 ms | 288 MB / 292 MB |
| a control character, 100 edits | 25 changes, 3,010,287 bytes (3.0 MB) | 67 / 81 / 181 ms | 23 ms | 314 MB / 319 MB |

| Readers back to back, 10 s | Text | Reads (answers of any status) | Read time median / max | Slowest health check meanwhile | API memory idle before / peak sampled (limit 402.7 MB) |
| --- | --- | --- | --- | --- | --- |
| 3 | 3 bytes a character | 498 | 56 / 205 ms | 79 ms | 292 MB / 309 MB |
| 5 | 3 bytes a character | 523 | 88 / 328 ms | 100 ms | 308 MB / 317 MB |
| 3 | control character | 239 | 120 / 278 ms | 45 ms | 319 MB / 338 MB |
| 5 | control character | 262 | 179 / 387 ms | 95 ms | 338 MB / 347 MB (86%) |

The limit of 25 cut the largest page by four, from 6.0 and 12.0 MB to 1.5 and 3.0 MB. The probe counts an answer of any status as a read and does not record the status, so it does not show that every read succeeded; the reads times and counts fit full reads. The memory in the second column is sampled just before each stretch, and the 5-reader stretch starts from what the 3-reader stretch left, not from idle. Against the level before the first stretch of each text (292 and 319 MB), the peak with 3 readers was 17 to 19 MB higher and with 5 readers 25 to 28 MB higher. With 5 readers on the largest pages the container stayed below the limit, with no out-of-memory kill and no restart, and the slowest light request during the reads took 100 ms. The baselines (288 to 338 MB) include what the earlier load and reads left in the process, so the headroom a freshly started API has is larger. Five readers is the most this probe tried: a larger number of readers, or the API with the baseline of a long-running process, is not measured.

## 7. Upload body slots

The API reads an upload whole into memory and holds at most four bodies per process; a fifth is refused with 503 `UPLOAD_CAPACITY_REACHED`. The probe (`probes.ts uploads`, on a fresh dataset label, run after the load and after the history probe) opened four uploads of 10,000,000 bytes from four accounts and sent 9,999,999 bytes of each, so each body was held in memory, and sampled the API container's memory about every 2 seconds. A fifth upload during the hold answered `503 UPLOAD_CAPACITY_REACHED`. The four were then cancelled by closing their connections. It ran twice, once after each run:

| API container memory | After run 1 | After run 2 |
| --- | --- | --- |
| Before the four bodies | 294.4 MB | 365.4 MB |
| Peak while four were held | 323.4 MB (+29 MB) | 367.1 MB (+1.7 MB) |
| After they were cancelled | 322.1 MB | 365.6 MB |
| Limit | 402.7 MB (384 MiB) | 402.7 MB |

Neither probe killed the container for memory or restarted it. The container's memory does not separate the bodies from memory the process could give back: the API allocates each declared body length at once, so four bodies hold at least 40 MB, but the peak rose by 29 MB and by 1.7 MB, differences of single samples inside the swing of the garbage collector (the history probe saw the same container move from 353 MB to 291 MB across 20 reads). In the second probe the baseline was 365 MB, so 40 MB of live bodies on top of live memory would have been above the limit; the container survived, which shows that part of that baseline was not live. Together with the highest memory run 1 itself reached (340 MB), four bodies reach at least about 380 MB, 94% of the limit; that sum is an addition of two separate measurements, not one measured state, and it is container memory, not the heap. The history readers and the upload bodies were never measured together: adding the 5-reader rise of section 6 (9 to 28 MB, depending on the baseline taken) to the sum above gives about 389 to 408 MB of 402.7 MB, an addition of maxima taken at different times and not one measured state, while the largest state actually measured (four bodies, 365 MB) stayed below the limit. The cap of four did its job in both probes. **Option for the user:** keep the cap and the in-memory read at this memory limit; the margin is thin enough that streaming into S3, or a lower cap, is worth revisiting if the two-process experiment or a larger body limit moves the ceiling. No body-read deadline was measured (a slow body is bounded by Node's default of 300 seconds).

## 8. Limits of this evidence

- A workstation with a Docker VM, ordinary use of the machine (load average 3 to 5 of 8) and no CPU burst credit model: the numbers approximate the deployment topology and do not prove the capacity of a t4g.small.
- Two runs of 15 minutes, one workspace of 50 cards, 15 users: no claim for more workspaces, more users, a different mix or an unstable network (System Design §9.2). The browser is not measured.
- The latency is a lower bound of the time from COMMIT to visible (section 3), and the run does not measure the COMMIT-to-answer gap per change.
- The pool figure is a saturation proxy, not a wait time, and the lock figure is a set of snapshots (section 4).
- The backup's effect on latency is not separated (section 4).
- Query plans were taken on a small dataset: they show the planner's choices and the cost at this size, and say nothing about the sizes at which an index starts to pay; the growth of `jobs` is an extrapolation (section 5).
- The probes ran after the load on the same stack, so their memory baselines include what the run left in the process; the history probe's memory is sampled about every 1.7 seconds.

## 9. Two API processes (BG.9)

The bounded scaling experiment of System Design §3.1, run locally with the driver and the dataset of this document. It does not change the deployed environment, which stays one API process without Redis.

**Topology.** The load stack of section 2 with `deploy/compose.scaling.yml`: the API service scaled to two containers (each `cpus: 2`, 384 MiB), Redis 8.6 with a password on the database network (no published port, 64 MiB), both APIs given a `REDIS_URL` with that password, and Caddy with `deploy/Caddyfile.scaling`, which sends each request to either API and keeps a long-polling session on the API that opened it (`lb_policy cookie`). The API refuses a `REDIS_URL` without a password unless its host is a loopback address; checked on this stack, the API and the worker each exited 1 with one `startup.failed` line naming `REDIS_URL` and not its value. That check proves a password is written, not that Redis requires it (a Redis without `requirepass` accepts any password); this Redis runs with `requirepass`, both APIs reported the Redis link `up` in readiness before the run, and a Redis client without the password was refused (`NOAUTH`).

**Method.** That of section 1, unchanged except for the transport: every observer used HTTP long-polling only (`--transport polling`, no upgrade to WebSocket), the transport whose sessions live in one process. The driver's HTTP requests carry no routing cookie, so each one went to either API: a change committed through one process reached the observers held by the other through Redis. Images built from the working tree on top of commit `4faa348` (the Redis rule added, nothing else in `apps/api/src` differs). The dataset was built on a fresh database through the two APIs: plan hash and shape hash as in section 1, and the shape matched the plan. 2026-12-21, 19:37 to 19:54 local time (1,030 s); load average 2.46, 3.02, 3.99 at the start and 2.76, 2.53, 3.05 at the end; the development stack was running idle next to it.

| Field | Two processes, long-polling |
| --- | --- |
| Changes made and answered | 483 |
| Eligible deliveries | 6,762 |
| Never observed | **0** (every one of the 15 observers: 0, no disconnect, no revoked subscription, no board-read error, no read still running at the end) |
| Within 2 seconds | **6,762 of 6,762 (ratio 1)**, the lower-bound measure of section 1 |
| Latency from answer to the observer's board read that shows the change | p50 52.6 ms, p95 106.2 ms, maximum 229.7 ms |
| Board read | p50 47.2 ms, p95 99.0 ms |
| Every successful driver action | p50 37.3 ms, p95 87.9 ms |
| Requests | 128 downloads, 512 reads, 167 moves (4 refused `ORDER_STALE`), 253 edits, 141 workflow steps (109 skipped), 255 comments, 37 uploads (14 skipped); no request failed |

**The sessions stayed on one process.** Caddy logged each Socket.IO request with the upstream that served it. Over the run (only the lines written after it started): 15 sessions (one per observer), 7 on one API and 8 on the other, **0 sessions with a request served by the other API**; 10,323 Socket.IO requests, 10,308 answered 200 and 15 closed by the client when the run ended (499). An API that receives a poll for a session it does not hold answers 400, and the client then drops its connection; neither happened.

**Negative control.** The same stack with Caddy on `lb_policy round_robin` and 3 users: each session's second poll reached the other API and was answered 400, and the driver could not connect (`xhr poll error`). The measurement above would therefore have shown a routing failure: sticky routing is required for long-polling with two processes, as System Design §3.1 says, and the cookie policy provides it.

**Resources.** CPU at most 33% (one API) and 43% (the other) of 200% each, PostgreSQL 43%, worker 24%, Caddy 10%, Redis 5%; the host services together at most 112% of 200%, 0 samples above two cores (Redis is not counted, as MinIO and Mailpit are not). Memory at most 310 MB and 296 MB of 402.7 MB for the two APIs, worker 113 MB, PostgreSQL 151 MB, Redis 8 MB of 67 MB. The memory limits of this topology add up to 1,728 MiB (two APIs 768, worker 256, PostgreSQL 512, Caddy 128, Redis 64), against the 2 GiB of a t4g.small. The API connections were at most 20 (both pools of 10), at most 15 in use at once, 0 lock waits in 206 snapshots; the two APIs share one `application_name`, so the "every connection of the pool in use" count of section 4 does not apply per process. Redis served 2,591 publishes over the stack's life (the dataset build, the dry run, the control and the run), none rejected or failed, and neither API logged a failed publish.

**Limits.** Two processes on one machine show process independence, not tolerance of a host failure (System Design §3.1). One run on one machine; the figures are not comparable to a WebSocket run on the same topology, which was not made. The routing evidence is Caddy's log of which upstream answered, not a count inside the APIs. A failed API process, which needs a new connection and a resynchronization, is not exercised here: the cross-process tests of the realtime module cover it with real processes and a real Redis. Every in-memory limit (rate windows, the sockets per account, the upload and download slots) was counted by each API on its own, as System Design §7.1 says of in-memory counters: the driver's HTTP requests reached either API, so a user could have used up to twice each limit. The mix stays inside the limits of one process (a test of the driver checks it), and no request of the run was refused by a limit, and the figures do not depend on it; a deployment with more than one API process must share these counters or accept that multiple.
