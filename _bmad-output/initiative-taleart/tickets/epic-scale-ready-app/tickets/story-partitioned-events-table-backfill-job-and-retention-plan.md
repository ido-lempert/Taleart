---
title: 'Partitioned events table, backfill job and retention'
type: 'feature'
ticket: '11'
created: '2026-11-28'
status: 'draft'
baseline_revision: 'a534384ea94c1d44678a6633aeda4ae173c85e5e'
route: 'full'
route_source: 'auto'
risk: 'high'
review: ''
review_source: ''
lenses_ran: []
review_loop_iteration: 0
context: ['{project-root}/_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md']
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `analytics_events` is one plain table: at hundreds of millions of rows, the daily `DELETE ... WHERE at < cutoff` bloats it and every index, and nothing bounds table size (R35, spine AD-24). A plain table cannot become partitioned in place.

**Approach:** Opt in with `EVENT_PARTITIONING=on` (default `off`: nothing changes). The jobs role builds a new range-partitioned table (month, on server time `received_at`), copies the old rows in resumable batches while ingest keeps running, then swaps names in one short transaction. The jobs role keeps months ahead and a DEFAULT partition; retention drops whole partitions. Docs state the overshoot; the AD-10 wording is corrected.

## Boundaries & Constraints

**Always:** `off` = no code path touches the table (same migration, indexes, `DELETE ... at`). Ingest SQL, event-sink, metrics SQL and API contract do not change. The copy is a job under the AD-20 runner (advisory lock, never a start-up migration). Ingest never depends on a job (DEFAULT partition catches a missing month). No event is deleted by the move: the old table is kept after the swap until the operator drops it. `SCHEMA_VERSION` stays 1 (no migration step changes); `migrateAnalytics` must stay a no-op on both shapes, so the new table reuses the three existing index names. Every swap and retention DDL runs with `lock_timeout`.

**Never:** In-place conversion; copy inside `migrate`; partition on the client's `at`; changing metrics queries or the event-sink; a queue sink; automatic drop of the old table; data move code before the owner approves this plan.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Off (default) | `EVENT_PARTITIONING` unset/off, plain table | Identical to today, retention deletes by `at` | n/a |
| Backfill with live ingest | on, plain table with N rows, beacons arriving | Copy by (received_at, id) up to a watermark (now - 5 min), catch-up rounds, swap; every row exactly once | A batch failure rolls back that batch; next run resumes from the new table's max key |
| Resume / repeat | job killed, restarted, run twice | Continues; `INSERT ... ON CONFLICT (id, received_at) DO NOTHING`, no duplicate | Second holder of the lock skips |
| Wrong client time | `at` is 6 days old (accepted) or year 2000 (direct SQL) | Row sits in the partition of `received_at` (now); metrics read it by `at` as before | Ingest still drops `at` outside -7 d/+1 h |
| Month rollover, jobs on | 1st of month | Partitions exist (current + 3 ahead) | Job logs each created partition |
| Month rollover, no jobs task | all months pre-created are used up or jobs off | Rows land in DEFAULT, nothing fails; next jobs run moves them into a new partition | Job logs warn when DEFAULT is not empty |
| Swap lock cannot be taken | long query holds the table | `lock_timeout` 5 s, ROLLBACK, state unchanged, retried next run | Logged, not an error |
| Swap tail too big | more than 200000 rows in the catch-up window | ROLLBACK, another catch-up round | Logged |
| Retention, partitioned | cutoff = now - 400 d | Partitions whose upper bound <= cutoff are detached then dropped; DEFAULT rows older than cutoff deleted by row | Detach lock timeout: retry 3x, then skip to the next daily run |
| Rollback after swap | operator reverses | Documented SQL: copy rows with received_at >= swap time into the old table, rename back | Verified by the integration spec |
| Older release against partitioned table | previous image inserts and runs `DELETE ... at` | Works (same table name and columns) | n/a |

</frozen-after-approval>

## Open Questions

1. **DETACH CONCURRENTLY vs the DEFAULT partition (spine contradiction).** PostgreSQL docs (16 and 18): "`CONCURRENTLY` ... is not allowed if the partitioned table contains a default partition." AD-24 asks for both. Options: (A, recommended) keep DEFAULT, retention uses plain `DETACH PARTITION` (ACCESS EXCLUSIVE on the parent, milliseconds, `lock_timeout` 3 s, retry) then `DROP`; worst case ingest and metrics stall up to 3 s once a day, never fail. (B) No DEFAULT, `DETACH CONCURRENTLY`, ingest creates a missing partition on the 23514 error: no lock stall, but a DDL path in the ingest hot path and the safety net becomes code. (C) No DEFAULT and jobs required: a missed month fails ingest (rejected: breaks "web tasks with jobs off").
2. **Retention boundary (privacy wording).** Recommended: drop whole partitions only, no row trim: kept at least 400 days, at most 400 days + the rest of the month (up to about 431 days), counted from `received_at`. A trim would repeat today's daily delete cost and give up the benefit. Owner confirms the privacy page may say "400 days, then deleted" -> "at least 400 days and at most 431 days when partitioning is on". Option: trim the boundary partition by row delete (exact 400, no gain over today's cost).
3. **Old table after the swap.** Recommended: kept as `analytics_events_old` (rollback path, disk doubled), the job logs its size daily, the operator drops it by documented SQL. Option: the job drops it after N days (needs a new variable).

## Code Map

- `libs/server/analytics/src/lib/migration.ts` -- unchanged. `received_at timestamptz NOT NULL DEFAULT now()` already exists (since f8813357), so no column is added and old rows already hold a real receive time. Index names `analytics_events_zone_at_idx`, `_at_idx`, `_zone_type_visitor_idx` must exist on the new parent, else the start-up migration would rebuild one on a huge table.
- `libs/server/analytics/src/lib/ingest.ts`, `event-sink.ts` -- unchanged; both INSERTs omit `received_at`, so the default routes the row.
- `libs/server/analytics/src/lib/metrics.ts` (lines 84-119) -- 7 queries `WHERE zone_id = $1 AND at >= $2 AND at < $3`; no partition-key predicate, so each reads every partition by the `(zone_id, at)` index (about 15 partitions + DEFAULT). Left unchanged on purpose; a `received_at >= from - 1 h` prune is a later optimisation (valid because ingest accepts `at <= now + 1 h`).
- `libs/server/analytics/src/lib/retention.ts` -- `DELETE FROM analytics_events WHERE at < $1`; becomes shape-aware. Existing spec asserts the exact SQL for the plain shape; keep it passing.
- `apps/api/src/jobs.ts` -- `backgroundJobs`, `runLocked` (try-lock `taleart:job:<name>`), job `analytics-retention` (atStart, daily). Add job `analytics-partitions`.
- `apps/api/src/process-roles.ts` -- add `eventPartitioning: 'off' | 'on'` read like `TALEART_SWEEP`; `apps/api/src/main.ts` 223-240 schedules jobs only once the schema row is current.
- `apps/api/src/db.ts` -- `SCHEMA_VERSION = 1`, pinned by `process-roles.spec.ts` line 153; not touched.
- Readers of the table: `metrics.ts`, `retention.ts`, `ingest.ts`, `event-sink.ts`, `apps/api/src/app.spec.ts` (TRUNCATE at 353 and 13012, seeds 12526, `SELECT *` 12661, `information_schema.columns` list 12667 must stay `at, group_id, id, project_id, received_at, tale_id, type, visitor_hash, zone_id`), `apps/docs/scripts/analytics-shots.mjs:306` (INSERT with old `at`). No export reader and no foreign key into the table exist.
- `deploy/contract/env-contract.json` (EVENT_SINK entry at 316 is the template), `docker-compose.yml`, `.env.example` (generated by `deploy/contract/generate-env-example.mjs`), `apps/docs/src/app/pages/env-table.generated.ts` (generated).
- Docs: `analytics-reference.ts:134,319` and `analytics-guide.ts:111` and `legal-privacy.ts:422` say "400 days"; `scale-guide.ts`, `operator-release-notes.ts`.
- Spines: `architecture-taleart/architecture-taleart.md` AD-10 (line 110) and the 2026-10-23 amendment (line 78); scale spine AD-24.

## Tasks & Acceptance

**Execution:**
- [ ] `libs/server/analytics/src/lib/partitioning.ts` (new) -- layout detection from `pg_partitioned_table`; `ensureMonthPartitions`; create `analytics_events_next`; copy batch; verify; swap; DEFAULT repair -- the whole data move as small tested functions
- [ ] `libs/server/analytics/src/lib/partitioning.spec.ts` (new) -- unit spec with a fake `Db`: SQL shape, bounds in UTC (`+00`), batch keyset, refusal paths
- [ ] `libs/server/analytics/src/lib/retention.ts` + `retention.spec.ts` -- partitioned branch (drop by upper bound, DEFAULT row delete, lock_timeout retry); plain branch byte-identical
- [ ] `libs/server/analytics/src/index.ts` -- export the new functions
- [ ] `apps/api/src/process-roles.ts` + `process-roles.spec.ts` -- `EVENT_PARTITIONING` (`off` default; unknown value refuses to start)
- [ ] `apps/api/src/jobs.ts` + `main.ts` log line -- job `analytics-partitions` (atStart, every 1 min while a backfill runs, else daily): maintain partitions; on+plain: one time-boxed (50 s) backfill step; shared try-lock `analytics-layout` also taken by `analytics-retention`
- [ ] `apps/api/src/events-partitioning.spec.ts` (new) -- integration against real PostgreSQL in its own database (pattern of `process-roles.spec.ts`): seeded backfill with concurrent inserts, kill and resume, forced swap failure, rollback SQL, retention drop, metrics and `app.spec` analytics blocks on the partitioned shape
- [ ] `deploy/contract/env-contract.json`, `docker-compose.yml`, regenerate `.env.example` and the docs env table -- variable `EVENT_PARTITIONING`
- [ ] docs (`analytics-reference.ts`, `analytics-guide.ts`, `legal-privacy.ts`, `scale-guide.ts`, `operator-release-notes.ts`) -- retention bound, switch on/off, rollback, screenshots only if a visible page changes (retention row)
- [ ] spines -- AD-10 wording corrected to the code; AD-24 fixed for question 1 and for "received_at already exists"

**Acceptance Criteria:**
- Given 5 million seeded rows and `EVENT_PARTITIONING=on`, when ingest continues for the whole move, then after the swap `count(*)` and a per-month `count` plus `sum(id)` of the new table equal the old table's up to the swap id, and the swap lock is held under 5 s.
- Given the job is killed at any step, when it restarts, then it resumes with no duplicate and no missing id.
- Given `off`, when the API runs the existing suites, then no new SQL runs against `analytics_events`.
- Given AD-10 is corrected, then the parent spine names the code's columns and the docs state the retention bound.

## Implementation Notes

## Plan Change Log

## Review Triage Log

## Design Notes

**Decisions and evidence.** PostgreSQL docs (16.16 and 18): a table cannot become partitioned; a primary key must include the partition key, so `(id, received_at)`; a DEFAULT partition is scanned (ACCESS EXCLUSIVE on it) when a partition is attached or added; `DETACH CONCURRENTLY` is not allowed with a DEFAULT partition and not in a transaction block; ATTACH takes SHARE UPDATE EXCLUSIVE on the parent and skips the scan of a new table with a valid CHECK. Supported versions: compose runs 16, the parent adopted 18; everything used exists in both (CI runs the integration spec on both images). `received_at` is the key because ingest bounds `at` to [-7 d, +1 h] but a database client can still store anything; `received_at` comes from the database clock (`now()`), so all web tasks agree.

**Shape.** `analytics_events_next`: same columns, `id bigint NOT NULL DEFAULT nextval('analytics_events_id_seq')`, `PRIMARY KEY (id, received_at)`, FK `project_id`, `PARTITION BY RANGE (received_at)`, same three indexes plus `analytics_events_received_at_idx`, a comment marker for ownership. Partitions `analytics_events_pYYYYMM` (UTC months, bounds written with `+00`) from the month of the oldest row to now + 3 months, plus `analytics_events_default`. A new month is created as a standalone table and ATTACHed (SUE on the parent); if DEFAULT holds rows of that month, they are moved first in one transaction.

**Copy and the late-commit trap.** Ids come from a sequence but commit out of order, so an id cursor can skip a late committer. The copy therefore walks `(received_at, id)` keyset up to a watermark `W = now() - 5 min` (needs a temporary `CREATE INDEX CONCURRENTLY` on the old table's `received_at`), repeats rounds with a new watermark, and resumes from the new table's max key (no state table). Retention keeps deleting from the old table meanwhile (the layout lock keeps the swap away); a row copied then deleted is purged again from the new table.

**Swap (one transaction).** `SET LOCAL lock_timeout = '5s'`; `LOCK TABLE analytics_events IN ACCESS EXCLUSIVE MODE` (waits for in-flight inserts, blocks new ones for a moment; the buffered sink absorbs it); copy rows with `received_at >= W - 10 min` with ON CONFLICT DO NOTHING (cap 200000, else ROLLBACK); compare the window counts; rename old to `analytics_events_old` and its indexes to `*_old`; rename next and its indexes to the final names; `ALTER SEQUENCE analytics_events_id_seq OWNED BY analytics_events.id`; COMMIT. Any failure rolls the whole transaction back: the old table stays live, only the `_next` table remains, resumable.

**Retention (partitioned).** Per day under the layout lock: drop partitions whose upper bound <= `now - 400 d` (plain DETACH, `lock_timeout` 3 s, 3 tries, then DROP of the detached table), then `DELETE FROM analytics_events_default WHERE received_at < cutoff`. Overshoot: a partition is dropped only when its last row is 400 days old, so a row lives up to 400 d + the rest of its month.

**Switching.** On: set `EVENT_PARTITIONING=on` on the jobs task; the move runs by itself, progress is logged. Off before the swap: the job pauses, `_next` is kept (abandon with `DROP TABLE analytics_events_next`). Off after the swap: the table stays partitioned and maintenance and retention follow the actual shape (the flag only starts a move). Back to plain: documented SQL (copy rows since the swap into the old table, rename back), tested.

**Row counts to plan for.** The repo has no volume figure. Plan with 1 million events a day: about 400 million rows within retention, roughly 100 GB with indexes. At 10-20 thousand rows a second a backfill takes 6-12 h; the spec measures 5 million rows and states the rate. The old table needs the same disk again until it is dropped.

**AD-10 wording vs code (exact differences).** Parent text: "`project_id`, `zone_id`, `frame_id`, `tale_group_id` and `tale_id` ..., the event name, and client and server timestamps." Code: `group_id` (not `tale_group_id`); no `frame_id` column (a zone has one frame since AD-17, so the 2026-10-23 amendment "events keep `frame_id`" is also wrong); `tale_id` only for `view` and `click`; the "event name" is column `type`, one of `impression|open|view|click` (`ANALYTICS_EVENT_TYPES`; no names like `tale_viewed`); `visitor_hash` (SHA-256 of project id + visitor id) is not mentioned; client time is `at`, server time is `received_at` (already present); `id bigserial` and, after this story on a partitioned table, key `(id, received_at)`; no foreign key except `project_id`. AD-24's "event row shape does not change" is true for columns and false for the key.

**Risk rating: high (data move on a live table).**

## Verification

**Commands:**
- `pnpm nx test server-analytics` -- expected: all pass, plain-shape retention SQL unchanged
- `pnpm nx test api` -- expected: pass (needs `TEST_DATABASE_URL`, PostgreSQL 16)
- `pnpm nx test api -- events-partitioning` against `postgres:16-alpine` and `postgres:18-alpine` -- expected: pass on both
- `pnpm nx run api:generate-env-example` and `pnpm nx test docs` -- expected: no diff after generation, docs spec pass
- `pnpm nx lint server-analytics api` and `pnpm nx typecheck api` -- expected: clean

**Data-integrity checks (in the integration spec, each fails the run):** count and `sum(id)` per month old vs new; no `(id, received_at)` duplicates; `max(id)` of the sequence >= every id; no id missing in the new table up to the swap id; rows inserted during the copy, during the swap wait and after the swap all present exactly once; a killed copy at each step resumes to the same totals; DEFAULT empty after maintenance; a swap forced to fail leaves the old table live and the row count unchanged.

**Risks (what could lose or duplicate events):** late-committing lower ids skipped by a cursor (guard: watermark, overlap window, ON CONFLICT, verify); rows written between the last copy and the swap (guard: ACCESS EXCLUSIVE lock plus tail copy under it); sequence reset or two owners of the sequence (guard: same sequence, OWNED BY moved in the swap); retention dropping a partition while the backfill still needs it (guard: layout lock, drop only on partitioned shape); rows landing in DEFAULT then blocking ATTACH (guard: repair step); swap stalling ingest (guard: lock_timeout, buffered sink); a start-up migration rebuilding an index on the new table (guard: identical index names, spec); disk doubling; old release against the new shape (works, spec).
