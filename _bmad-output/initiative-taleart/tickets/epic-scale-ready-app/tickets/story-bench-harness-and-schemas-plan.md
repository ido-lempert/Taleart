---
title: 'Bench harness and schemas'
type: 'feature'
ticket: '12'
created: '2026-11-28'
status: 'built'
baseline_revision: 'f078b562811dfd37a930432c78e819ec02224cc9'
route: 'full'
route_source: 'auto'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context: ['{project-root}/_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md']
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** No one can measure a deployment the same way twice, and no schema backs the result or the `profile-facts.json` that the docs build will later gate prices and capacity on (R36, AD-27).

**Approach:** `apps/bench` runs one fixed scenario (demo seed, 3 zones, 95% `GET /delivery/v1/zone`, 5% beacons) against the built API on its own `_bench` database and writes a result file. Two versioned JSON Schemas under `deploy/contract/schemas/` describe the result and `profile-facts.json`.

## Boundaries & Constraints

**Always:** The database name ends in `_bench` and differs from DATABASE_URL and TEST_DATABASE_URL; every new variable is in `env-contract.json` with scope `test`; the result is validated against its schema before it is written; NFR-006 target is p95 <= 300 ms with a 50 requests/s floor.

**Never:** The docs table and provenance gate (story 14.13), IaC-side runs, any `_test` or production database, a step that edits the files of stories 14.2 and 14.8.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Local run | Postgres reachable, API built | result.json validates, names app and contract version, profile, rate at p95 | none |
| Bad database name | `_test`, production or same as DATABASE_URL | refused before any connection | Error naming the rule |
| Missing build | no dist/apps/api/main.js | stops before touching the database server's data | Error says to build |
| Rate misses target | p95 above 300 ms or failures | run stops, result records the last passing step and `stoppedBy` | none |

</frozen-after-approval>

## Code Map

- `apps/bench/src/{config,scenario,stats,schemas,run,main}.mjs` -- guard and settings, fixed scenario, percentiles, validators, orchestration, entry.
- `deploy/contract/schemas/{bench-result,profile-facts}.schema.json` -- the two schemas, JSON Schema 2020-12, `schemaVersion` 1.0.0.
- `deploy/contract/env-contract.json`, `.env.example` -- BENCH_* variables (scope test); `.env.example` is generated.
- `apps/api/src/env-contract.spec.ts` -- the source guard now also scans `apps/bench/src`.
- `apps/api/src/demo-seed.ts` (TALEART_SEED_DEMO), `sign-in-methods.router.ts` (setup/password), `delivery.router.ts`, `analytics.router.ts` -- reused unchanged.

## Tasks & Acceptance

**Execution:**
- [x] `apps/bench/**` -- harness, project.json, vitest config, spec
- [x] `deploy/contract/schemas/*` -- both schemas
- [x] `deploy/contract/env-contract.json`, `.env.example`, `apps/api/src/env-contract.spec.ts` -- variables and guard
- [x] `package.json`, `package-lock.json` -- autocannon 9.0.0 (dev)

**Acceptance Criteria:**
- Given a local Postgres and a built API, when `nx run bench:bench` runs, then the result file validates against `bench-result.schema.json` and names app version, contract version, profile and requests/s at the p95 target.
- Given a database named `x_test` or `taleart`, when the harness starts, then it refuses before connecting.
- Given a profile-facts file lacking region, date, an Amazon link, Free Tier link and date, or a capacity run id, when validated, then it fails.

## Implementation Notes

- Decision (2026-11-28): autocannon 9.0.0 runs on Node 24.22.3 (smoke-run with the seeded scenario); kept. It has no p95 in its histogram, so the harness collects each response time from the `response` event and computes p95 itself.
- Decision (2026-11-28): the spine's Conventions table says the bench runs against `_test`; AD-27 and the task say `_bench`. `_bench` wins; the spine table line is stale.
- Decision (2026-11-28): the seed is the existing demo seed (TALEART_SEED_DEMO through the API's own setup), so the fixed zone count is the demo's 3, asserted.
- Decision (2026-11-28): the delivery rate limit is off for the run (one load machine would measure the limit, not the app); it is stated in the code, not hidden.
- Decision (2026-11-28): CPU headroom is the host's idle share (the API and load tool share the machine locally); database headroom is peak connections against max_connections. Scope field marks CPU as `host`.
- Decision (2026-11-28): contractVersion left at 1.0.0 (parallel stories edit the same file); the owner bumps it at acceptance.
- Decision (2026-11-28): no operator doc page; the harness is a developer and CI tool. Docs table is 14.13.

## Plan Change Log

## Review Triage Log

Quick lens, 14 findings: 6 patched, 8 not patched.
- patch (medium) missing build checked after DROP DATABASE -- check moved to the start of runBench.
- patch (high, already fixed) PATH read tripped the contract guard -- read through a name list; guard spec passes.
- patch (medium) BENCH_RUN_ID, BENCH_CONNECTIONS validated late or rounded -- validated in readConfig, tests added.
- patch (medium) API crash during load unnoticed -- assertAlive after each step.
- patch (low) SIGTERM then fixed sleep -- waits for exit, SIGKILL after 10 s.
- patch (low) dead `kept` in beacon pre-check -- removed.
- low, no change: guard compares names only and DATABASE_URL may be unset (the _bench suffix is the hard guard); measured mix not recorded; log-text coupling to the seed; freeTier required on every line (decision: link the Free Tier overview); 90% rate tolerance now in the schema text; schema formats note added; .gitignore and spec-scan comments are not this change.

## Verification

**Commands:**
- `nx run bench:test`, `nx run api:test` (env-contract spec) -- expected: pass
- `nx run bench:bench` with BENCH_STEP_SECONDS=4 -- expected: result.json written, meets floor
