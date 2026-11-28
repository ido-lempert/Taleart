---
title: 'Refactor sweep'
type: 'refactor'
ticket: '15'
created: '2026-11-28'
status: built
baseline_revision: 'fc30c22472b554f32ce4c0e6373cda252af01f7a'
route: 'full'
route_source: 'auto'
risk: 'low'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Stories 14.1 to 14.14 deferred or accepted low and medium findings and left small rough edges (lint warnings, a missing `api:typecheck`, a stalled SSE socket at shutdown, S3 error shapes, a schema that does not tie its nulls to `source.mode`, a contract description that overstates the Web SDK's retry). Cleanup only (epic rule): scope is set here from those findings.

**Approach:** Compile the deferred list, triage each candidate with evidence into DO, DEFER-AS-STORY or DROP, implement only DO (pure cleanup or a clear defect of this epic's own code, no change to defaults, variable names, API shapes or documented behaviour), one commit per area. Deferred items become proposed stories in `deferred-work.md`.

## Boundaries & Constraints

**Always:** R28 holds: the existing suites pass unchanged. A defect that a doc or the contract describes is fixed in the same change as its page. The postgres-limiter-with-jobs-off warning is a log line only.

**Never:** New behaviour, endpoints, variables or features; changing defaults; touching `.github/workflows/ci.yml` or the contributor note (story 14.18); marking the ticket done.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| S3 key too long | `prefix + key` over 1024 bytes | `InvalidStorageKeyError`, no request | none |
| S3 delete-by-prefix fails after a batch | batch 2 of 2 throws or reports errors | error says how many were removed (`removed`) | original error as `cause` |
| Stopped SSE reader at shutdown | client stops reading | its socket is destroyed after the stream closes | none |
| Postgres limiter, jobs off | `LIMITER_STORE=postgres`, `TALEART_JOBS=off` | one warn line at start | none |
| Bench result | `source.mode` local (or no source) with null `database`/headroom, or target with values | schema rejects | validation errors listed |

</frozen-after-approval>

## Deferred list and triage

Sources read: `deferred-work.md`; the Review Triage Logs and Implementation Notes of the fifteen plans of this epic; the three review files under `architecture-scale-deployment/reviews/` (checked against current code: their findings were patched earlier, except the one marked DO below); `git log 353cfe85..HEAD` (41 commits) and its diff; lint and tsc of every touched project.

| # | Candidate (source) | Verdict | Evidence |
|---|---|---|---|
| 1 | Lint warnings the epic added: 9 non-null assertions in storage specs and `storage-contract.ts`, 1 in `partitioning.ts`, 4 in `events-partitioning.spec.ts` | DO | Lint of 8 projects: all other warnings are pre-epic (blame). Fixed without `!`; same behaviour. |
| 2 | `nx run api:typecheck` missing (14.9 and 14.11 plans cite it; `nx show project api` has no such target) | DO | Added a `typecheck` target (`tsc -p tsconfig.app.json --noEmit`); passes on the tree. No behaviour change. |
| 3 | Stalled SSE socket not force-closed at shutdown (14.5 deferred) | DO | `closeStreams` ends the transport then destroys the response; a spec holds a paused client and sees the connection count reach 0. Fixes a defect of 14.5's own R32 claim ("stops cleanly"). |
| 4 | S3 raw SDK error for keys over 1024 bytes (14.6 deferred) | DO | `checked()` throws `InvalidStorageKeyError` before any request; unreachable for uuid keys. |
| 5 | S3 `deleteByPrefix` gives no partial count when a later batch fails (14.6) | DO | Error carries `removed` and says so; unit specs for batch 2 throw and for S3 `Errors`. |
| 6 | Warning for `LIMITER_STORE=postgres` with jobs off (14.9 deferred, `deferred-work.md`) | DO | `limiterJobsNote` logs a warn on a jobs-off process; log line only. It cannot know sibling tasks, so it is a reminder, not a verdict (Decision 1). |
| 7 | Bench schema: nulls not tied to `source.mode` (14.14) | DO | A local run with null `database`/headroom validated; schema now ties them (target: null, otherwise objects). 1.1.0 is not released; version unchanged. |
| 8 | `runStep` samples CPU in target mode (14.14) | DO | `cpuTimes()` was read and discarded when no sampler; now read only with a sampler, helper `idlePercent`. |
| 9 | Contract and router comment say the Web SDK "sends the batch again" on a 503 (docs-claims review item 6; only the contract text was left) | DO | `libs/web-sdk` retries once and ignores Retry-After; contract description, `.env.example` (generated) and `analytics.router.ts` comment corrected. The compose-scoped docs table does not carry the variable. |
| 10 | Stale comment: `main.ts` says builds live in `SDK_BUILDS_DIR` only | DO | Comment now names the S3 case. |
| 11 | Duplicated INSERT SQL in the event sink (14.10 rejected as cosmetic) | DROP | Two shapes by design: direct takes scalar project/zone/visitor (asserted by the pre-epic `ingest.spec.ts` parameter positions, which must pass unchanged, R28), buffered takes per-row arrays. Merging changes the direct statement. |
| 12 | Leftover `Buckets` / old limiter helpers | DROP | `Buckets` is the live Delivery and public-read limiter (`rate-limit.ts`, used by `app.ts`); `throttle.ts` was rewritten on the port. |
| 13 | Unused exports after the storage port change (`listKeys` etc.) | DROP | Script over every export added by the epic in `apps/api/src`, `libs/server`, `apps/bench`, `apps/docs/scripts`: none unused outside its own file and specs; no `listKeys` left. |
| 14 | `SDK_BUILDS_DIR` description inconsistent | DROP | Contract text, `.env.example`, `install.ts`, `deploy/README.md` and `main.ts` agree, including the S3 note and `off`; image default `/data/sdk-builds` matches the Dockerfile. |
| 15 | Other env-contract descriptions vs code | DROP | Checked pool reserve (6), sweep 1 h age and 5 min first run, hourly limiter delete, batch cap, EVENT_BUFFER_MIN: all match code. |
| 16 | Docs generated variable table not in the search index (14.13, low) | DEFER-AS-STORY | New search behaviour. Story: "Docs search finds the generated variable and profile-fact rows". Verify: searching a variable name opens the Variables page. |
| 17 | Docs gate does not cross-check facts with the bench result's value and profile (14.13) | DEFER-AS-STORY | New gate rule. Story: "Docs gate checks a published figure against its bench result". Verify: a fact whose value differs from the run's result fails the build. |
| 18 | Compose has no `stop_grace_period` above 10 s (14.5) | DEFER-AS-STORY | Changes the default Compose file's behaviour (on-prem R28). Story: "Compose gives the API its shutdown deadline". Verify: `docker compose stop` waits up to the 20 s deadline. |
| 19 | Fleet with jobs off everywhere never purges ended limiter counters (14.9, medium unverified) | DEFER-AS-STORY | Growth never measured. Story: "Measure limiter_counters growth, then purge on the write path if it matters". Verify: a run of N distinct keys with no job leaves a bounded table. Item 6 only warns. |
| 20 | S3 `get()` buffers the whole object (14.6) | DROP | Same as disk; documented; callers read small documents, bulk reads use `getStream`. |
| 21 | Buffered sink `close()` retries 3 rounds only (14.10) | DROP | Documented loss bound; fix is new behaviour. |
| 22 | Same-ms mtime ties evict by name (14.2); 416 keeps public Cache-Control; `etagMatches` widens; `mockRestore` not in `finally`; rate-limit message wording; `twoInstances` cast; generated `Amazon subdomains`; `matched-then-404` route label | DROP | Each was rejected or accepted with a reason in its plan; none is a defect of the epic's code that a cleanup should touch. |
| 23 | `deploy/README.md` variable table lacks the event, role, sweeper and limiter variables (14.10 deferred it to 14.13, which generated only the docs-site table) | DO | `git grep` shows none of `EVENT_*`, `TALEART_MIGRATE/JOBS/SWEEP*`, `LIMITER_STORE`, `TALEART_INSTANCES` in the README although compose passes them; seven rows added from the contract's wording. Docs only. `.env.docker.example` stays as is: it lists only what an install must set. |
| 24 | Strict-boolean release note (14.1) | DROP | Present in `operator-release-notes.ts`. |
| 25 | Prom-client unmaintained (14.5 / reality review) | DROP | Recorded and accepted in 14.5's notes; replacing it is a new decision. |

## Code Map

- `libs/server/storage/src/lib/s3-storage.ts` -- `checked()`, `deleteByPrefix` partial count; `s3-storage.unit.spec.ts` specs; `storage-contract.ts` `streamOf` helper used by `local-disk-storage.spec.ts` and `s3-storage.spec.ts`.
- `libs/server/analytics/src/lib/partitioning.ts` and `apps/api/src/events-partitioning.spec.ts` -- non-null assertions.
- `apps/api/src/http/mcp.router.ts` (`Session.res`, `closeStreams`), `shutdown.spec.ts`.
- `apps/api/src/limiter-config.ts` (+spec), `main.ts` (warn, comment), `http/analytics.router.ts` (comment), `apps/api/project.json` (typecheck).
- `apps/bench/src/run.mjs`, `bench.spec.mjs`, `deploy/contract/schemas/bench-result.schema.json`.
- `deploy/contract/env-contract.json` (EVENT_BUFFER_MAX text), `.env.example` (generated), `deploy/README.md` (seven rows).
- Not touched: `.github/workflows/ci.yml`, the contributor note, `README.md` (another agent's edit).

## Tasks & Acceptance

**Execution:**
- [x] Commit 1 storage: S3 key limit, partial delete count, lint, specs.
- [x] Commit 2 analytics: non-null assertions.
- [x] Commit 3 api runtime: SSE destroy, limiter jobs note, `api:typecheck`, comments.
- [x] Commit 4 bench and schema.
- [x] Commit 5 contract wording, generated example and `deploy/README.md` rows.
- [x] Commit 6 tickets: this plan and `deferred-work.md` (append).

**Acceptance Criteria:**
- Given a default environment, when the suites of api, server-access, server-storage, server-tales, server-analytics, contract, docs and bench run, then they pass without edits to pre-existing assertions (R28).
- Given the Garage backend, when the S3 spec runs, then the port contract passes for S3.
- Given the epic's own files, when lint runs, then none of the warnings the epic added remain.

## Implementation Notes

Implemented directly by the main agent (the edits are small and already identified by the triage). Verified in a clean `git archive HEAD` export with only these files copied in; API tests against `taleart_1415_test` (dropped afterwards); S3 spec against Garage `taleart-s3-1415` on port 3911 (removed afterwards). `nx run-many -t test,lint,build -p api server-access server-storage server-tales server-analytics contract docs bench`: all passed. Remaining lint warnings (all pre-epic): `app.spec.ts`, `mcp.*.spec.ts`, `contract` specs, docs scripts and docs specs. `tsc -p apps/api/tsconfig.spec.json` has many pre-existing errors (specs are not type-checked by any target); the new `typecheck` target covers the app sources only.

Decisions (2026-11-28, no human available):
1. The jobs-off note is a `warn` line on any process with `LIMITER_STORE=postgres` and `TALEART_JOBS=off`. A process cannot see whether a sibling runs the jobs, so in the documented topology (web tasks off, one jobs task) each web task logs it once at start; the text says to keep one task on. Chosen over `info` because the owner asked for a warning.
2. The schema change is not a version bump: 1.1.0 is unreleased in this epic.
3. `api:typecheck` covers `tsconfig.app.json` only (spec files carry pre-existing type errors that are outside a cleanup).

## Plan Change Log

## Review Triage Log

Quick lens, 2026-11-28, 6 findings: 3 patched, 3 rejected.

| Finding | Verdict | Route | Evidence |
|---|---|---|---|
| `res.destroy()` right after `transport.close()` can cut the final chunk of a healthy reader | medium | patch | The SDK's `close()` only calls `res.end()`. Now the response is destroyed on a 1 s grace timer (cleared on `close`), so a reading client gets its clean end; the stalled reader is cut after 1 s. Both shutdown specs pass. |
| Bench schema: a target run may omit `database`; no spec for no-source with null database | low | patch | `then` now requires `database` (null); specs added for both. |
| Wording "tries once more at its next send" is broader than the code for a page-closing beacon | low | patch | Contract, `.env.example` (regenerated) and router comment now say "not when the page is closing". |
| `deleteByPrefix` throws a plain Error (with `removed`, `cause`) only when `removed > 0`; raw error otherwise | low | rejected | Callers (sweepers) only log; unifying adds a wrapper to the first-batch path for no reader. |
| `checked()` runs twice on `getStream`; no spec for `get`/`delete` with a long key | low | rejected | Redundant but harmless; all methods share `checked()`, covered through `put`, `stat`, `getStream`. |
| `limiterJobsNote`'s `jobsOn` is always false at its call site | low | rejected | The helper is the tested unit; the parameter keeps it correct on its own. |

## Verification

**Commands:**
- From a clean export: `nx run-many -t test,lint,build -p api server-access server-storage server-tales server-analytics contract docs bench` and `nx run api:typecheck` -- expected: pass.
