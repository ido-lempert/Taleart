---
title: 'CI runs the tests, the env guard and the S3 contract suite'
type: 'chore'
ticket: '18'
created: '2026-11-28'
status: built
baseline_revision: 'fc30c22472b554f32ce4c0e6373cda252af01f7a'
route: 'oneshot'
route_source: 'auto'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: [quick]
review_loop_iteration: 0
context:
  - _bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** No workflow runs tests, lint or build (story 1.2 was dropped), so a break of the env contract guard, a port contract suite or lint reaches main unseen. AD-18 requires every port's contract suite to run in CI against a real backing service (R27, R31).

**Approach:** One workflow `.github/workflows/ci.yml` on push and pull request: Node 24.22.3, `npm ci`, a PostgreSQL service, the pinned Garage backend from `libs/server/storage/test-backend/start.sh`, a guard step that fails when an S3 spec is skipped, then `nx run-many -t test,lint,build`. The env contract guard and the contract-vs-Compose-vs-examples checks are part of `api:test`.

**Decisions (owner: "continue by yourself", recommended picks taken, 2026-11-28):**
1. Gradle plugin: strip it from `nx.json` inside the CI workspace, the way the Dockerfile does (no Java install, faster, one convention; the native SDK projects are then not in the graph).
2. Database: service `postgres:16-alpine` (the Compose image), user/password `taleart`, database `taleart_test`, `TEST_DATABASE_URL=postgres://taleart:taleart@localhost:5432/taleart_test` set explicitly in the job env (also the specs' default).
3. S3 not skipped: before the main run, vitest runs the three S3 specs with the JSON reporter and a node check fails the job unless every file ran, at least one test passed and none was skipped or pending.
4. Projects: every non-native, non-e2e project, by exclusion (`--exclude`), so a new library is covered without editing the workflow.
5. actionlint run locally (Homebrew binary); the workflow is also reproduced from a clean `git archive HEAD` export.
6. Contributor note: a short "Run the checks" section in README.md (no existing place explains how to run tests).

## Boundaries & Constraints

**Always:** `permissions: contents: read`; concurrency group cancelling superseded runs; job timeout; actions pinned at the major versions the other workflows use; no secrets.

**Never:** touch source, specs, the contract or docs pages; edit `nx.json` in the repository; mark the ticket done.

</frozen-after-approval>

## Implementation Notes

Files: `.github/workflows/ci.yml`, README.md section "Run the checks". Reproduced from a clean `git archive HEAD` export (npm ci, gradle strip, throwaway postgres on 55432, Garage via start.sh on 39018): guard passed (21+3+2 S3 tests, 0 skipped), fails when S3_TEST_ENDPOINT is unset; run-many test,lint,build: 46 tasks succeeded in 3m52s. actionlint 1.7.12 clean. Not verifiable here: the GitHub runner itself ($GITHUB_ENV, service container, setup-node cache).

Oneshot: a new workflow file and a README section, about 100 lines, no code.

## Plan Change Log

## Review Triage Log

- medium, patched: guard reused one report file (stale pass); now removed before each run and the spec must be in the report.
- medium, patched: cancel-in-progress also cancelled main commits; now off on main.
- medium, patched (precaution): `--parallel=1` so projects never share the test database concurrently.
- low, patched: README wording on skipped S3 specs and the Gradle strip.
- low, rejected: push + pull_request double runs (the ticket asks for both triggers; different concurrency groups by design).
- low, rejected: Garage AWS test keys visible to later steps (test-only keys, no real AWS use in the job).
- false: early-return skip pattern (the three specs use describe.skip); exclude of absent project names (run-many accepted it, 46 tasks passed); direct vitest call (guard only, main run goes through nx).

## Verification

**Commands:**
- `actionlint .github/workflows/ci.yml` -- expected: no findings
- the workflow's steps from a clean `git archive HEAD` export against a throwaway postgres and the Garage backend -- expected: all green, S3 guard passes
