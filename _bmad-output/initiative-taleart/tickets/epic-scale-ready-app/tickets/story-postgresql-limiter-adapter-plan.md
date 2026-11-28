---
title: 'PostgreSQL limiter adapter'
type: 'feature'
ticket: '9'
created: '2026-11-28'
status: built
baseline_revision: 'a534384ea94c1d44678a6633aeda4ae173c85e5e'
route: 'full'
route_source: 'auto'
risk: 'high'
review: 'quick'
review_source: 'pinned'
lenses_ran: [quick]
review_loop_iteration: 0
context:
  - _bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The credential limiters count in process memory, so N API instances multiply a guesser's allowance by N (spine AD-21, R34).

**Approach:** `LIMITER_STORE=postgres` adds a `PostgresLimiterStore` on an UNLOGGED table behind the 14.8 port, with one contract suite run for both adapters. `TALEART_INSTANCES` (declared by the deployment, honour system) above 1 with the memory store stops the API at start.

**Decisions (owner: "continue by yourself", recommended picks taken, 2026-11-28):**
1. Table `limiter_counters(limiter text, key text, count int, expires_at timestamptz, PRIMARY KEY (limiter, key))`, UNLOGGED, created by a module-owned `migrateLimiterCounters` in libs/server/access, a new migration step `access (limiter counters)` after `access (zone keys)`; SCHEMA_VERSION 1 -> 2 and the pinning spec updated.
2. Expiry is stored as epoch ms in a `bigint` column (`expires_at_ms`), time taken from the injected `now` of the adapter (so the contract suite can drive an injectable clock on both adapters).
3. `recordFailure` is one atomic upsert: insert, or on conflict update only when the row is live and `count < max` (count + 1, window kept, or moved with `refresh`), or restart an expired row at 1; a key at its allowance is not written (the statement returns the row unchanged).
4. `clear` is `DELETE ... WHERE` (callers read first, so it runs only when a counter exists); `get` is a plain SELECT on the primary.
5. Any pg error from the adapter surfaces as thrown; `FailureLimiter` already maps it to `LimiterUnavailableError` (503, fail closed).
6. Expired rows are deleted by job `limiter-counters-expiry` (hourly, under the advisory-lock job runner, only when jobs are on and LIMITER_STORE=postgres) and opportunistically by the upsert replacing an expired row.
7. `TALEART_INSTANCES`: int >= 1, default 1, checked at start in main.ts before the database opens; > 1 with LIMITER_STORE not `postgres` throws a message naming both variables. Spine AD-21 is amended to "declared by the deployment (honour system), no instance registry".
8. Env contract 1.4.0: `LIMITER_STORE` (enum memory|postgres, default memory) and `TALEART_INSTANCES` (int, min 1, default 1), scope api, composePass true.

## Boundaries & Constraints

**Always:** memory stays the default and unchanged (R28); only failures write; a write is skipped once at the allowance; the table holds only limiter name, key, counter and expiry; the docs state that UNLOGGED counters reset on a crash or Multi-AZ failover and that a store error answers 503.

**Never:** Redis; an instance registry; touching libs/server/analytics; changing delivery/public-read limiters; new error codes.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Cross-instance lockout | two apps, one database, postgres; 5 wrong passwords split over both | the next attempt on either is 429 | none |
| Memory, two apps | same, memory | not shared (each keeps own) | none |
| Store down | postgres store throws | password sign-in answers 503 | `LimiterUnavailableError` |
| Declared fleet on memory | `TALEART_INSTANCES=2`, memory | API refuses to start | message names both variables |

</frozen-after-approval>

## Code Map

- `libs/server/access/src/lib/limiterStore.ts` -- port, `MemoryLimiterStore`, `FailureLimiter`; add nothing but reuse.
- `libs/server/access/src/lib/postgresLimiterStore.ts` -- NEW adapter, `migrateLimiterCounters`, `purgeExpiredLimiterCounters`; export from `libs/server/access/src/index.ts`.
- `libs/server/access/src/lib/limiterStore.contract.ts` (+ specs) -- shared contract suite for both adapters.
- `apps/api/src/db.ts` -- migrations list, `SCHEMA_VERSION`; `apps/api/src/process-roles.spec.ts` pins the step list.
- `apps/api/src/limiter-config.ts` -- NEW: `limiterStoreFromEnv`, `instancesFromEnv`, startup refusal; wired in `apps/api/src/main.ts` into `auth.limiterStore`; `apps/api/src/jobs.ts` gets the expiry job.
- `apps/api/src/app.ts` -- `AppAuth.limiterStore` already exists; the HTTP 503 test and the two-instance test go in `app.spec.ts`.
- `deploy/contract/env-contract.json`, `docker-compose.yml`, `.env.example`, `apps/docs/src/app/pages/env-table.generated.ts`, docs pages (`scale-guide.ts`, `operator-release-notes.ts`, `security.ts`, `sign-in-methods-reference.ts`, `docker.ts`), `docs-data.spec.ts` (the planned-row assertion), spine AD-21.

## Tasks & Acceptance

**Execution:**
- [ ] adapter, migration, purge, contract suite, db.ts step and version -- per decisions 1-6
- [ ] limiter-config, main.ts wiring, jobs.ts expiry job -- decisions 6-7
- [ ] app.spec.ts: 503 on a failing store; two instances share (postgres) / do not share (memory)
- [ ] env contract 1.4.0, compose, .env.example, generated table, docs pages, spine AD-21 -- decision 8

**Acceptance Criteria:**
- Given two apps over two pools and LIMITER_STORE=postgres, when failed password sign-ins are counted on one, then the other refuses at the allowance.
- Given a store that throws, when a password sign-in is attempted, then the answer is 503.
- Given TALEART_INSTANCES=2 and memory, when the API starts, then it refuses with a message naming both variables.
- Given the memory default, behaviour and tests are unchanged.

## Working rules and verification

- Stay on branch feat/scale-deployment; no worktrees, no branch switches, no push. Do not touch libs/server/analytics (another agent plans there). Do NOT commit; the caller commits.
- Shared files (db.ts, app.ts, main.ts, env-contract.json, .env.example, docker-compose.yml, the generated docs table, docs pages, the spine): re-read right before editing, small targeted edits. Leave the uncommitted .gitignore and skills-lock.json alone. Do not touch the git-ignored pnpm-lock.yaml.
- Local `npm exec nx` fails (git-ignored pnpm-lock.yaml). Verify from a clean `git archive HEAD` export under `$CLAUDE_JOB_DIR/tmp/<unique dir>`: symlink node_modules, strip the gradle plugin from the export's nx.json with `node -e "const f='nx.json',c=JSON.parse(require('fs').readFileSync(f,'utf8'));c.plugins=c.plugins.filter(p=>!String(p.plugin||p).includes('gradle'));require('fs').writeFileSync(f,JSON.stringify(c,null,2))"`, set `NX_DAEMON=false NX_NO_CLOUD=true NX_TUI=false CI=true`, copy only YOUR changed files in. Clear export dirs with `find <dir> -mindepth 1 -maxdepth 1 -exec rm -rf {} +`.
- API tests need Postgres: use database `taleart_149_test` on the shared local Postgres container (TEST_DATABASE_URL name must end `_test`); drop it when done.
- Run `nx run-many -t test,lint -p api docs server-access <others touched>` and `nx build docs`. Regenerate docs data with `nx run docs:generate-docs-data`; `.env.example` is regenerated last (find its generator in the repo). `.env.docker.example` only if operator-facing; the docs spec requires every variable in it to be in the docker.ts table. If a two-factor spec in app.spec.ts ('a wrong password for an enrolled user...') fails once, re-run it alone and report it (suspected clock-window flake).
- The contract spec pins only the major version; bump `contractVersion` to 1.4.0.
- Docs wording: replace every `planned` mark for LIMITER_STORE (scale-guide.ts, operator-release-notes.ts, security.ts, sign-in-methods-reference.ts; update the 'marks the limiter store as planned' assertion in docs-data.spec.ts to Available) with accurate text incl. the UNLOGGED loss bound and the fail-closed 503, and that TALEART_INSTANCES is honour system.

## Review Triage Log

| # | Finding | Verdict | Route | Evidence |
|---|---------|---------|-------|----------|
| 1 | `recordFailure` recurses without a bound | low | patch | Real only under repeated concurrent clear/expiry; bounded to 2 retries then throws (503, fail closed). Applied 2026-11-28. |
| 2 | Column `expires_at_ms bigint` vs decision 1 `expires_at timestamptz` | false | rejected | Decision 2 states the epoch-ms column; the table still holds only name, key, counter, expiry. |
| 3 | `docker.ts` / `.env.docker.example` untouched | false | rejected | Plan: only if operator-facing; neither file names the variables, the docs spec only ties the two together. |
| 4 | `#planned` section removed from release notes | false | rejected | Nothing links to it; no other planned item remains. |
| 5 | `twoInstances` teardown relies on a cast | low | rejected | Works; a test-only tidy-up with more code. |
| 6 | Expiry job only where TALEART_JOBS is on; a fleet with jobs off everywhere never purges ended rows | medium (marked unverified growth) | defer | Docs say so; rows of ended windows are replaced by the next failure on the same key. Record in deferred-work. |

## Plan Change Log

- 2026-11-28: patch for finding 1 applied by the caller (no loopback).
