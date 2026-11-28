---
title: 'Bench against a deployed target'
type: 'feature'
ticket: '17'
created: '2026-11-28'
status: built
baseline_revision: 'b7fde2621dfd36b2ac39e52afed2db185aaff2fd'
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

**Problem:** `apps/bench` only measures an API it starts itself on its own `_bench` database, so the IaC repository cannot run it against a deployed profile after `apply` (R36, AD-26, AD-27).

**Approach:** A target mode, switched on by `BENCH_TARGET_URL`: the same scenario (95% `GET /delivery/v1/zone`, 5% `POST /delivery/v1/events`) against that base URL with site keys it is given. It starts nothing, seeds nothing, writes only beacons (which can be turned off), and writes the same result file under schema 1.1.0, where what cannot be measured remotely is null.

**Decisions (2026-11-28, taken without a human, recommended option each):**
- Site keys are stored hashed, so no token can read them back and issuing one would modify the target. The admin-token lookup is dropped: `BENCH_TARGET_KEYS` (comma-separated `tas_` keys, secret) is the only source. The tale group a beacon names is read from the zone delivery itself.
- A target needs `BENCH_ALLOW_REMOTE=yes` unless its host is `localhost`, `*.localhost`, `*.local`, a loopback address or a private IP (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7, fe80::/10); the refusal message says so. A name that looks like production is not special-cased: every public host needs the flag.
- Beacons write events into the target. They are on by default when the target passed the guard, and `BENCH_BEACONS=off` skips them (reads only, `beaconShare` 0). The run logs which it does.
- `BENCH_TARGET_URL` together with `BENCH_DATABASE_URL` is refused (two modes at once).
- A remote target also requires `BENCH_PROFILE`, `BENCH_REGION` and `BENCH_API_INSTANCE`, since this machine's size is not the target's.

## Boundaries & Constraints

**Always:** Target mode makes only `GET /delivery/v1/zone` and `POST /delivery/v1/events` calls; a result validates against the schema before it is written; old 1.0.0 results stay valid; the schema bump is minor (new optional fields, nulls allowed only from 1.1.0); new variables are in `env-contract.json` with scope `test` and `.env.example` is regenerated; the guard refuses before any request is sent.

**Never:** Seeding, setting up an admin, issuing or rotating keys, deleting anything on the target; reading the key out of logs or the result file (the result carries the target's origin, never a key or credentials); touching `apps/api/src/main.ts`, `app.ts` or `apps/docs`; marking the ticket done.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Local target | `BENCH_TARGET_URL=http://localhost:3000`, 1+ keys | runs, result has `source.mode` target, null database and CPU headroom | none |
| Remote, no confirm | `https://api.example.com` without `BENCH_ALLOW_REMOTE=yes` | refused before any request | Error names the rule and the flag |
| Remote, confirmed | flag set, profile, region, API instance given | runs with beacons on unless `BENCH_BEACONS=off` | Error when profile, region or instance missing |
| Beacons off | `BENCH_BEACONS=off` | only reads, `beaconShare` 0, `readShare` 1 | none |
| No or bad key | no keys, or a key the target refuses | stops with the zone and status | Error, nothing written |
| Both modes | TARGET_URL and DATABASE_URL both set | refused | Error |
| Old result | a 1.0.0 file | still validates | none |

</frozen-after-approval>

## Code Map

- `apps/bench/src/config.mjs` -- `readConfig`: add the mode switch; `benchDatabaseName` guard stays for local mode.
- `apps/bench/src/target.mjs` (new) -- `isLocalHost`, `readTarget(env)` (URL, guard, keys, beacons).
- `apps/bench/src/scenario.mjs` -- `buildRequests(zones, visitor, now, {beacons, zoneCount})`: the 3-zone assertion stays for the seeded mode; `beacons:false` drops the beacon.
- `apps/bench/src/run.mjs` -- `runBench` splits: shared `measure()` (warm-up, steps, summary) and a `runTarget` path; `runStep` takes a sampler that may be null (no CPU idle, no connections).
- `apps/bench/src/main.mjs` -- calls the right mode, prints the beacon notice.
- `deploy/contract/schemas/bench-result.schema.json` -- 1.1.0.
- `deploy/contract/env-contract.json`, `.env.example` -- BENCH_TARGET_URL, BENCH_TARGET_KEYS, BENCH_ALLOW_REMOTE, BENCH_BEACONS.
- `apps/api/src/env-contract.spec.ts` -- guard scans `apps/bench/src` already; change only if the new file breaks it.
- `apps/bench/src/bench.spec.mjs` -- tests; one test runs target mode against a tiny in-process HTTP server.
- Reuse unchanged: `stats.mjs`, `schemas.mjs`, `appVersion`, `contractVersion`.

## Tasks & Acceptance

**Execution:**
- [ ] `apps/bench/src/target.mjs`, `config.mjs` -- target settings and guard
- [ ] `apps/bench/src/scenario.mjs`, `run.mjs`, `main.mjs` -- target run, shared measuring, null headroom
- [ ] `deploy/contract/schemas/bench-result.schema.json` -- 1.1.0: schemaVersion enum, optional `source` {mode local|target, baseUrl origin, beacons boolean}, `database`, `headroom.cpu`, `headroom.database` nullable only under 1.1.0 (if/then keeps 1.0.0 strict)
- [ ] `deploy/contract/env-contract.json`, `.env.example` -- four variables, scope test, regenerated last
- [ ] `apps/bench/src/bench.spec.mjs` -- guard, parsing, request building, schema old and new, in-process target run

**Acceptance Criteria:**
- Given a local target and keys, when the bench runs in target mode, then it starts no API, creates no database, validates and writes a result with null CPU and database headroom.
- Given a public host without `BENCH_ALLOW_REMOTE=yes`, when the bench starts, then it refuses before any request and the message names the flag.
- Given `BENCH_BEACONS=off`, when it runs, then no POST is sent.
- Given a 1.0.0 result from before, when validated, then it passes.

## Implementation Notes

- Decision (2026-11-28): zone keys are `tak_...` (a `tas_` site key needs a `zone` parameter the scenario does not send), so `BENCH_TARGET_KEYS` takes `tak_` keys only; the first draft said `tas_` and the live run caught it.
- Decision (2026-11-28): contractVersion is not bumped here; the owner bumps it at acceptance (another story's 1.2.0 hunk is in the same file).
- Decision (2026-11-28): the bench nx target still depends on `api:build`, also in target mode (an nx run builds the API needlessly); left, since splitting the target is outside this ticket.
- Verified live: the built API on a throwaway `taleart_1417_bench` database treated as a remote target (Docker compose not used: its image build would bake other agents' unfinished API changes and take long); beacons on and off, remote refusal.

## Plan Change Log

## Review Triage Log

Quick lens, 7 findings: 3 patched, 1 fixed directly, 3 not patched.
- patch (medium) `.env.example` default BENCH_DATABASE_URL tripped the both-modes refusal -- only a value other than the default counts.
- patch (medium) `BENCH_PROFILE`/`BENCH_REGION` = `local` (the .env.example defaults) passed the remote requirement -- `local` no longer counts for a remote target.
- patch (medium) target fetches without timeout and with bare `fetch failed` -- 15 s timeout, message names the target and key position.
- patch (low) stale `scenario.zones` schema description -- reworded.
- low, not patched: 1.1.0 nulls not tied to `source.mode` (fix adds schema branching, no named harm); whole-file prettier reformat of the schema (formatting only, content equal); unused CPU sampling in `runStep` in target mode (no effect).

## Verification

**Commands:**
- `npm exec nx run-many -t test,lint -p bench api` from a clean export -- expected: pass
- Run target mode against a local install (docker compose, else the locally started API) -- expected: result validates
