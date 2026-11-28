# Adversarial review: architecture-scale-deployment (draft, 2026-11-28)

Verdict: NOT READY. Two ADs contradict the parent (AD-23 vs AD-11; AD-18 vs AD-23), one contradicts the code it relies on (AD-20), and several seams between the app repo and the IaC repo have no owner. Fixable with spine edits; no redesign needed.

Code verified: apps/api/src/{main,db,app}.ts, http/{public-media.router,rate-limit,credentials,sign-in-methods.router,sdk.router}.ts, libs/server/{storage,analytics,tales}, docker-compose.yml, deploy/api-entrypoint.sh.

## Blocking findings

### F1. AD-23 vs parent AD-11: "answer If-None-Match before any database lookup" re-opens unpublished media
Today `public-media.router.ts` does `findPublishedMedia` first, then compares `If-None-Match`; the code comment says "304 while published, 404 at once after (AD-11)", with `Cache-Control: public, no-cache`. AD-23 moves the 304 before the DB lookup (content-addressed key) and replaces no-cache with `max-age=MEDIA_CACHE_SECONDS`. A client or CDN holding the file gets 304 forever after unpublish, so revocation never arrives; AD-22's "within MEDIA_CACHE_SECONDS" is false for conditional requests. Two stories (media router, CDN) each obey AD-22 and AD-23 and break AD-11.
Fix: an If-None-Match 304 is allowed only after the publication check (the check may use the existing 30 s in-process cache). Keep the DB-free path only for the SDK bundle and pinned builds (not publication-gated). State the real window: 30 s in-process cache (`PUBLIC_MEDIA_CACHE_TTL_MS`) + `max-age` + `stale-while-revalidate` (same value, so up to about 150 s at the defaults, not 60). Say so in AD-22, and reconcile with the Deferred bullet.

### F2. AD-18 vs AD-23: default is not "today's behaviour"
AD-18 says no variables means behaviour as before. AD-23 gives media `public, max-age=60, stale-while-revalidate=60` by default, versus today's `no-cache` (revalidate every use). On-prem users silently get a revocation lag. Only `DELIVERY_CACHE_SECONDS` defaults to 0.
Fix: `MEDIA_CACHE_SECONDS` default 0 (emits `no-cache`); the scale profile raises it. Make this an explicit rule: every cache window defaults to today's behaviour.

### F3. AD-20 assumes code that does not exist: skipping migrate() drops the TALE_MEDIA_MIGRATION switch
`setTaleMediaDocumentsEnabled(taleMediaMigrationEnabled())` is called inside `migrate()` (db.ts). The module default is `enabled = true`. With `TALEART_MIGRATE=off` (the web tasks the spine prescribes), migrate() is skipped, so `TALE_MEDIA_MIGRATION=off` is ignored. During a rolling deploy next to old-release tasks that refuse `taleMedia` elements, new web tasks write them anyway. The runbook the spine calls "part of the runbook" breaks. Also the spine never says how TALE_MEDIA_MIGRATION relates to TALEART_JOBS (continueTaleMediaMigration is a job).
Fix: AD-20 must say that the env-derived flags (tale media switch, test element types) are applied at startup independent of the migrate role. Fold TALE_MEDIA_MIGRATION into the contract and say which role runs `continueTaleMediaMigration`.

### F4. AD-20 "forward-only, expand then contract" has no mechanism, and `off` instances cannot verify their schema
`migrations` in db.ts is an idempotent list of `IF NOT EXISTS` steps run at every start; there is no schema version table. An `off` web task cannot tell whether the `only` task has run; it starts against an old or half-migrated schema and fails at request time. `/ready` (AD-25) checks only `SELECT 1`, so the ALB admits it. Rolling deploy order (migrate task first, then web) is a runbook sentence, not an enforced rule.
Fix: add a schema-version row written by the migrate role, an app-expected version, and make `/ready` and start refuse when `off` and the schema is older than expected (and warn if newer).

### F5. AD-26 "unchanged Compose file" cannot select S3
docker-compose.yml lists an explicit `environment:` set for the api (no `env_file`, no pass-through). `MEDIA_STORAGE`, `S3_*`, `LIMITER_STORE` etc. never reach the container, and `deploy/api-entrypoint.sh` only derives RP_*/PUBLIC_API_URL. Either the trial profile edits the Compose file (violates "unchanged") or the app repo must change it (not stated in any AD). Also S3 credentials: the AWS SDK default chain (instance profile, `AWS_*` variables injected by ECS) is invisible to AD-19, so "only variables named in the contract" and "unknown variable logs a warning" fight each other (ECS injects `AWS_CONTAINER_*`).
Fix: say that the app repo's Compose passes every contract variable through (`env_file` or generated block, checked by the AD-19 generator), and that credentials come from the default provider chain, with `AWS_*` listed in the contract as an allowed-unmanaged family.

### F6. AD-27 vs Consistency Conventions: the bench needs a `_test` database; the IaC runs it "after apply" on RDS
Parent convention: integration tests and the bench run against a database ending in `_test` (spine repeats this). AD-27 has the IaC repo run `apps/bench` against the freshly applied stack. Either the bench refuses (the guard blocks the benchmark) or the guard is bypassed, writing seeded data into the deployment's database. Seed data into a production-shaped RDS may also collide with real tenants.
Fix: the bench targets a dedicated `taleart_bench` database/stack (named in the contract), keeps the `_test`-style guard as `_bench`, and the IaC profile creates a separate bench database or runs against a throwaway apply.

## High findings

### F7. AD-24 "event row shape does not change" is false; the parent AD-10 text is already out of sync with the code
Code: `analytics_events(id bigserial PRIMARY KEY, project_id, zone_id, group_id, tale_id, type, visitor_hash, at, received_at)`. Parent AD-10 says `tale_group_id`, `frame_id`, event names `tale_viewed`; code has `group_id`, no frame_id, types `impression|open|view|click`. Spine claims it preserves AD-10 without noting the drift. Range-partitioning by `at` requires the partition key in every unique constraint, so the PK must become `(id, at)`: a shape change. `at` is the client timestamp: a client-chosen value decides the partition. Out-of-range `at` (far past/future) lands in no partition and the insert fails, unless ingest bounds it or a DEFAULT partition exists. Nobody owns creating next month's partition: web tasks with `TALEART_JOBS=off` would hit 500s on the first of the month. Dropping whole monthly partitions also changes the retention promise (`ANALYTICS_RETENTION_DAYS` = 400): up to about 430 days are kept, or retention must delete rows in the boundary partition.
Fix: partition on `received_at` (server time), document the PK change, add a DEFAULT partition, assign partition pre-creation to the migrate role (and to the job, N months ahead) and make ingest never depend on the job being on. State the retention bound or keep a row-delete for the boundary month. Fix the parent AD-10 wording (or state the code as the truth).

### F8. AD-22 storage port is under-specified; three owners will extend it differently
Port today: `put, putStream, get(): Buffer|null, delete`. The sweepers use a separate `ListableStorage.listKeys(folder) -> {key, modifiedAt}` (local disk only). `sdk.router.ts` uses direct fs (`readdir/stat/rename/utimes`) for pinned builds and "keep last N by mtime". The media router relies on `sendMediaBytes` (Range support for video) over a Buffer. AD-22 needs: streamed ranged read, stat/head (for `/ready` probe and ETag), list (sweepers), mtime-ordered pruning (SDK builds). The spine lists none of these. The S3 adapter story, the media-router story and the SDK-builds story each add a different method. "Any instance can rebuild the local copy from the store" is also unsound for the bundle: the bundle ships in the image, so during a rolling deploy two instances hold different "current" bundles; with shared `sdk-builds/` plus a prune-to-5 by mtime, instance A can prune a hash instance B just served.
Fix: define the port methods in the spine (`getStream(key, range)`, `stat`, `listKeys`, `put*`, `delete`) as one contract suite; decide that SDK-build retention is keyed on build hash and recency recorded in the store (or pruned only by the jobs role).

### F9. AD-21 limiter port: semantics and sync/async mismatch
Existing limiters are in-process token buckets (`Buckets.get(client, now)`, sync, burst + perSecond; five sites: credentials, sign-in-methods, provider-login, plus invitation/reset paths). AD-21 specifies a Postgres "counter and expiry" upsert: a different algorithm, so the same input yields different 429 timing across adapters, and the port becomes async at every call site. Unspecified: fail-open or fail-closed when the DB is down; a flood of guesses becomes a DB write per request (a DoS amplifier on the sign-in path, the very thing AD-21 says it avoids on the hot path). `TALEART_INSTANCES` is a hand-set number: autoscaling or a forgotten setting defeats "refuses to start with memory"; the guard is advisory, not enforceable.
Fix: define the bucket semantic (burst/perSecond, stored as tokens + timestamp), mandate a per-instance pre-check so only failures (not every attempt) write to PG, specify fail-closed for credential limits, and make the refuse-to-start check depend on a deployment-declared value verified by the IaC contract test, or drop the claim.

### F10. AD-26/AD-27: the interface between repos has no schema owner
`profile-facts.json` (written by IaC, read by the docs build in this repo) and the bench result file have no schema, version or owner. IaC repo and docs story each model it. Likewise `/health` vs `/ready` paths: the code exposes `/api/v1/health` only (app.ts `v1.get('/health')`), the spine says `/health` and `/ready` and never says the base path; the ALB target-group path and the Compose healthcheck will differ. Also Stack says PostgreSQL 16 while parent says 18 `[ADOPTED]`, and RDS must offer the pinned version: a silent downgrade of an adopted decision.
Fix: add `deploy/contract/profile-facts.schema.json` (versioned, in this repo, IaC conforms), pin health/ready paths in the contract, and record the PG version as either an amendment of the parent or a "16 now, 18 target".

## Medium findings

- AD-20 jobs: "orphan sweepers have no caller today" (confirmed: nothing schedules them) but they only support the local-disk `listKeys`; on S3 the sweeper needs the F8 list method or it silently never runs. An advisory lock makes `on` safe but does not make a daily job run once per day: with N instances each acquires the lock in turn and each runs the purge. Add a last-run record. The jobs task in the diagram is just an API process with `serve` on; there is no `TALEART_SERVE=off`, so a "jobs task" also serves traffic and the ALB must be kept off it by config.
- AD-25 shutdown: main.ts already has a hard-coded 20 s deadline and `pool.end()`; AD-24's buffered sink must flush before `pool.end()` and AD-25 must close SSE streams before `server.close()`. Two stories edit the same function; give the ordering in the spine. Also `/metrics` and `/ready` should sit outside the public rate limiters and be unreachable through the public proxy path.
- AD-24 503 with `Retry-After` is a Delivery API contract change (AD-3 contract first, SDK retry behaviour); no AD assigns the OpenAPI and SDK update.
- AD-19: existing variables (TRUST_PROXY, DELIVERY_RATE_LIMIT_*, SDK_BUILDS_DIR/KEPT, WEB_SDK_FILE, TALEART_MCP, TALE_TEST_ELEMENT_TYPES, RP_*, PUBLIC_API_URL) must all be seeded into the contract in the first story; "invalid value stops start" changes behaviour for variables that are lenient today; state which. `TALEART_MIGRATE/JOBS/INSTANCES/METRICS` all use the `TALEART_` prefix while the adapter selectors do not; fine, but the convention table should say which family a new variable joins.
- AD-23 `GET /zone` shared caching: the response embeds placements computed at read time and per-tale visibility; a revision `ETag` needs a revision that covers schedule boundaries (spine admits stale up to DELIVERY_CACHE_SECONDS) and any unpublish (AD-6/AD-11). A cached zone that lists media URLs for content that has since been unpublished is consistent with F1 only if both windows are stated together.
- Deferred: "Cross-instance cache staleness: the 30 s caches are accepted" contradicts AD-22's single 60 s figure (see F1). "MCP sticky sessions or off": the contract must say whether `TALEART_MCP` defaults on in the scale profile, or two profile authors choose differently. "Read replica and RDS Proxy: no app change": RDS Proxy pins sessions that use advisory locks and `pg_advisory_lock` session locks (migration lock, tale media continuation lock use session locks); this is app-visible and will bite, so it is not purely infrastructure.
- Structural seed: `libs/server/storage` etc. gain adapters, but AD-1 lint tags (Nx module boundaries) do not mention the new ports; "a module never imports an adapter" is not enforceable without a lint rule. Add a boundary tag or a lint rule.

## Enforceability of each Rule (short)

- AD-18: enforceable via contract suites and the "no variable set" CI job; add a test that boots with an empty environment (except DATABASE_URL).
- AD-19: enforceable if generation is checked in CI; otherwise drift returns. Name the CI check.
- AD-20: not enforceable as written (F3, F4).
- AD-21: guard on TALEART_INSTANCES is honour-system (F9).
- AD-22: "bucket is never public" is an IaC property; the spine only states it for the app. Add an IaC conformance check (block public access, OAC-only CloudFront).
- AD-23: contradicts AD-11 (F1), AD-18 (F2).
- AD-24: shape claim false (F7).
- AD-25: testable; paths unspecified (F10).
- AD-26: "unchanged Compose" false (F5); "no cloud SDK code outside the S3 adapter" enforceable by a lint/import rule; add it.
- AD-27: refuse-to-build rule is enforceable; the `_test` clash (F6) and the missing schema (F10) are not.
