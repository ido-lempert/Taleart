---
title: 'Two-instance end-to-end suite'
type: 'feature'
ticket: '14'
created: '2026-11-28'
status: built
baseline_revision: '2f26c1cc1a5698e27535dbd363015a92e523786f'
route: 'full'
route_source: 'auto'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Every scale claim (shared sign-in throttle, media and SDK builds off local disk, process roles, jobs run once, shutdown, buffered events) is proved today inside one process (`createApp` in a spec) or per port. Nothing proves them together with real processes, so a claim that only holds in one process would ship green.

**Approach:** A new Nx project `scale-suite` (not `*-e2e`, so CI's run-many selects it) that starts the built API bundle as real child processes, one migrate task then two web instances on one throwaway PostgreSQL database and one S3-compatible bucket, and checks the nine claims below, each a named test. Adds no runtime code (R28).

## Boundaries & Constraints

**Always:** The suite runs only `dist/apps/api/main.js` with an explicit environment; it owns `taleart_scale_*` databases and a Garage container it removes (or reuses `S3_TEST_ENDPOINT`); polls with timeouts, never fixed sleeps for a positive result; skips with a reason only when PostgreSQL or Docker/S3 is missing and `CI` is not `true`, and fails in CI; a negative control proves the shared-throttle probe detects a memory limiter.

**Never:** Change runtime code, variables of `env-contract.json` or defaults; touch `apps/api/src/app.spec.ts` or `apps/bench`; touch the `taleart-pg` container's existing databases; mark the ticket done.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Migrate task | `TALEART_MIGRATE=only` | exit 0, `taleart_schema_version` row = logged version, no listening | exit code and log tail in the message |
| Stale schema | `TALEART_MIGRATE=off`, empty database | `/health` 200, `/ready` 503 `checks.schema=failed`, other routes 503; ready by itself after a migrate run | none |
| Shared throttle | 5 failed sign-ins alternating A, B | next attempt on A and B: 429 with Retry-After, also with the right password | none |
| Memory limiter, 2 instances | `LIMITER_STORE=memory`, `TALEART_INSTANCES=2` | process exits non-zero naming both variables | none |
| Memory limiter, 1 instance each | same 5 failures | probe says not shared (401, 401) | negative control |
| Media | live group cover published via A | B: same bytes, same ETag, 304 on A's ETag; draft cover 404 on both while in bucket; bucket unsigned 403 | none |
| SDK builds | A and B each with their own bundle | B and a new C (empty folder) serve A's pinned build byte for byte | unknown hash 404 |
| SIGTERM | open MCP SSE stream | exit 0, code not signal, under 20 s, stream closed | none |
| Buffered events | `EVENT_SINK=buffered`, one-hour flush | 0 rows before SIGTERM, 1 after, counted by analytics API on another instance | none |
| Jobs once | retention lock held by another session | no instance deletes the expired event; after release exactly one logs the run | none |

</frozen-after-approval>

## Code Map

- `apps/scale-suite/project.json` -- `test` target: `dependsOn api:build`, never cached; `implicitDependencies api`. The `test` target itself is inferred from `vitest.config.mts` by `@nx/vitest`.
- `apps/scale-suite/vitest.config.mts` -- one file at a time, `globalSetup`, generous timeouts.
- `apps/scale-suite/src/global-setup.mjs` -- PostgreSQL probe, Garage via `libs/server/storage/test-backend/start.sh` (container `taleart-scale-garage-<pid>`, free port) or `S3_TEST_ENDPOINT`; skip reason or CI failure; removes its container.
- `apps/scale-suite/src/harness.mjs` -- spawn the bundle (pattern of `apps/bench/src/run.mjs` `startApi`), database make/drop, S3 helpers, HTTP helper, `until` poll.
- `apps/scale-suite/src/content.mjs`, `throttle.mjs` -- API fixtures; the throttle probe shared by the check and its negative control.
- `apps/scale-suite/src/{process-roles,limiter-config,shared-state,lifecycle}.spec.mjs` -- checks 1-2, 6, 3-5, 7-9.
- Reused, not changed: `apps/api/src/jobs.ts` (lock key `taleart:job:<name>`, retention at start under `analytics-layout`), `shutdown.ts`, `limiter-config.ts`, `sdk.router.ts` (pinned name = first 16 base64url chars of the bundle's SHA-256).
- `.github/workflows/ci.yml` (comment only: the exclusion already selects it), `README.md` (Run the checks).

## Tasks & Acceptance

**Execution:**
- [x] `apps/scale-suite/**` -- the project, harness and four specs -- the suite
- [x] `.github/workflows/ci.yml`, `README.md` -- document that CI runs it and how to run it locally

**Acceptance Criteria:**
- Given PostgreSQL and Garage, when `nx test scale-suite` runs, then all checks pass in under 5 minutes, three runs in a row.
- Given a shared limiter switched to memory, when the shared-throttle test runs, then it fails (proved by mutation, and by the negative control test).
- Given no Docker locally, when it runs, then it skips with the reason; given `CI=true`, it fails.

## Implementation Notes

- Decision 2026-11-28 (no human): check 8 is not observable through sweeper logs, because the sweepers' first run is a random delay up to five minutes after start and `TALEART_SWEEP_INTERVAL_HOURS` is in hours; no variable may be added. The suite tests the same advisory-lock mechanism through the analytics retention job, which runs at start under lock `taleart:job:analytics-layout`: another session holds the lock, two jobs-on instances start, an expired event (500 days) must survive a six second window (a negative assertion has no event to wait for), then after release exactly one instance logs `Deleted 1 analytics event(s)`. The lock key string is duplicated from `jobs.ts` on purpose (a change there fails the test loudly).
- Decision 2026-11-28: one database, one bucket prefix and one set of processes per spec file, so the files are independent; the Garage container is shared through `globalSetup`.
- Decision 2026-11-28: files are `.mjs` (like `apps/bench`), no tsconfig; `ci.yml` needs no step, because `CI=true` turns a missing backend into a failure inside the suite.
- Decision 2026-11-28: the `test` project has no `build` target, so `run-many -t build` skips it.
- No runtime defect found.

## Plan Change Log

## Review Triage Log

Quick review, 2026-11-28, one lens. Verdict per finding (route):
- startInstance leaks a child when never healthy -- medium (patch): child killed before rethrow.
- jobs-1 leaks if jobs-2 fails -- medium (patch): each pushed right after start.
- afterAll steps skip each other, S3 client leaks -- medium (patch): `tearDown` runs every step; `clear` destroys in finally.
- global-setup leaks Garage on throw, starts it when PostgreSQL is missing -- medium (patch): PostgreSQL checked first, container removed on every exit path, start.sh stderr kept in the reason.
- missing bundle skips -- low (patch): now a hard failure.
- MCP "stream closed" assertion cannot fail; no endpoint timeout -- low (patch): assertion dropped (exit 0 within 20 s is the evidence, as `shutdown.ts` hangs to the deadline otherwise), 15 s endpoint timeout added.
- check 3 matrix half covered -- low (patch): right password probed on A and B with Retry-After.
- B jobs check negative-only -- low (patch): asserts `jobs on,`.
- timeouts below the sum of inner waits -- low (patch): 240 s.
- cwd is the repository -- low (patch): scratch cwd per process.
- process-roles third test depends on the first -- low (patch): explicit assertion (the tests are ordered by design).
- check 8 post-release half cannot tell lock from no lock -- medium, accepted: the six second held-lock window is the lock proof, stated in the code and the decision above; not observable otherwise without new variables.
- port race between freePort and bind -- low, rejected: needs another process taking the port in a millisecond window; fails loudly after 60 s.
- mutation, three-runs and timing evidence not recorded -- false: recorded below in Verification.

## Verification

**Evidence (2026-11-28):** mutation (A and B started with `LIMITER_STORE=memory`, `TALEART_INSTANCES=1`) failed the shared-throttle test (`after` 401/401) and the ready-line test, media and SDK tests still passed; three consecutive runs 15/15 passed in 23 to 26 s; no `taleart_scale_*` database or container left.

**Commands:**
- `npx nx run-many -t test,lint,build -p scale-suite` -- expected: success
- `npx nx run-many -t test,lint,build -p api server-storage docs bench scale-suite` -- expected: success
