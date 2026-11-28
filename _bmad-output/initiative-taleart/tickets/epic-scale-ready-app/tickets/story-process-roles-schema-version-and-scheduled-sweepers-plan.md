---
title: 'Process roles, schema version and scheduled sweepers'
type: 'feature'
ticket: '5'
created: '2026-11-28'
status: 'built'
baseline_revision: 'b94c86567e32425702b1d27fea0eb8609d532f3c'
route: 'full'
route_source: 'auto'
risk: 'high'
review: 'quick'
review_source: 'pinned'
lenses_ran: [quick]
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** One image always migrates, serves and runs every background job, so a scale deployment cannot run a migrate-only task, a web-only task, or have orphan files swept. Environment flags are applied only inside migrate().

**Approach:** Add `TALEART_MIGRATE` (auto|only|off), `TALEART_JOBS` (on|off), `TALEART_SWEEP` (dry-run|on|off) and `TALEART_SWEEP_INTERVAL_HOURS` (24), a schema-version row, and a job runner that runs every background job under its own PostgreSQL advisory lock.

## Boundaries & Constraints

**Always:** With no variable set behaviour is unchanged (R28): migrate at start, jobs on, sweepers only log (dry-run). Runtime flags (TALE_MEDIA_MIGRATION) applied at start in every role, before migrate. Each job under its own advisory lock (try-lock; a holder elsewhere means skip). New vars in env contract (scope api, composePass true, contractVersion 1.3.0), docker-compose.yml, .env.example (regenerated last), generated docs table. Newer schema accepted.

**Never:** TALEART_INSTANCES or limiter work (14.9). No destructive sweeping by default. Do not mark the ticket done.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected | Error Handling |
|---|---|---|---|
| default | nothing set | migrate, serve, jobs on, sweep dry-run | none |
| migrate only | MIGRATE=only | migrate, write version, exit 0, no listen, no jobs | failure exits non-zero |
| web task, schema equal/newer | MIGRATE=off, row >= needed | serves, ready ok | none |
| web task, schema older or no row | MIGRATE=off, row < needed | listens but /api/v1/ready 503 naming `schema`, all other routes 503, no jobs | message logged |
| two instances | same job, two pools | exactly one runs the body at a time | the other skips |
| sweep dry-run / on / off | orphan file | logged only / deleted / never scheduled | none |

</frozen-after-approval>

## Code Map

- `apps/api/src/db.ts` -- migrate() (sets TALE_MEDIA flag inside: move out), advisory lock const; add SCHEMA_VERSION, schema-version table writer/reader.
- `apps/api/src/main.ts` -- start(): wire roles, flags, jobs (retention and continueTaleMediaMigration now here). Shared with 14.7 agent: small edits.
- `apps/api/src/http/ready.ts` -- marked slot for the `schema` check.
- `apps/api/src/app.ts` -- gate for 503 while schema older (small hook only).
- `libs/server/tales/src/lib/{tales,project-fonts,document-media}.ts` -- sweepers; add dryRun option (returns count that would be removed).
- `libs/server/analytics/src/lib/retention.ts` -- purge; lock lives in the job runner.
- `deploy/contract/env-contract.json`, `docker-compose.yml`, `deploy/contract/generate-env-example.mjs` -> `.env.example`, `apps/docs/src/app/pages/env-table.generated.ts` (`nx run docs:generate-docs-data`).
- Docs: scale-guide.ts, operator-release-notes.ts and others (grep planned/TALEART_MIGRATE), edit last.
- Spine `architecture-scale-deployment.md` AD-20 Rule text.

## Tasks & Acceptance

**Execution:**
- [ ] db.ts / new `apps/api/src/process-roles.ts` -- parse roles from env (invalid throws), applyRuntimeFlags, schema version
- [ ] new `apps/api/src/jobs.ts` -- advisory-lock runner, scheduler for retention + 3 sweepers
- [ ] main.ts, ready.ts, app.ts -- wire
- [ ] sweepers -- dryRun
- [ ] contract, compose, env example, generated table, docs, spine AD-20, runbook note
- [ ] specs per I/O matrix, flags in every role, lock exclusivity with two pools, migrate-only exit 0

**Acceptance Criteria:**
- Given no variable set, when the API starts, then it behaves as before plus a dry-run sweep log.
- Given two pools, when both run the same job, then the body runs once.

## Implementation Notes

## Plan Change Log

## Review Triage Log

## Design Notes

Decisions (2026-11-28, autonomous):
- Schema version = integer constant `SCHEMA_VERSION` in db.ts, bumped with any module migration change; a spec pins the migration-step list so a change forces a look. Hashes cannot be ordered for older/newer. Table `taleart_schema_version` (single row), written by migrate role at the end of migrate().
- Older schema with `off`: the process keeps running (no crash loop, recovers when migrate-only finishes), /ready answers 503 naming `schema`, other routes 503, jobs not started. Safe for rolling deploys: the load balancer never routes to it and old tasks keep serving.
- Sweepers default dry-run so R28 holds; scale profile sets `on`.
- Retention and sweepers first run delayed (<=5 min) after start, then each interval; try-lock per job.

## Verification

**Commands:**
- `nx run-many -t test,lint -p api docs server-tales server-analytics ...` and `nx build docs` from a clean export.

**House rules for the implementer (working tree is shared with two other agents):**
- Another agent edits `apps/api/src/http/sdk.router.ts` and its wiring in `main.ts`; another edits docs wording in `apps/docs/src/app/pages/{scale-guide,operator-release-notes,security,analytics-reference,profile-comparison,docker}.ts`. Re-read any shared file right before editing; small targeted edits; edit the docs pages only at the very end, re-reading them first. Shared: main.ts, db.ts, env-contract.json, .env.example, docker-compose.yml, env-table.generated.ts, the spine file.
- Do NOT commit. Leave `.gitignore` and `skills-lock.json` alone. Never delete or edit the root pnpm-lock.yaml.
- Local `npm exec nx` fails (git-ignored pnpm-lock.yaml). Verify from a clean `git archive HEAD` export under `$CLAUDE_JOB_DIR/tmp/<unique>`: symlink node_modules, strip the gradle plugin from the export's nx.json with `node -e "const f='nx.json',c=JSON.parse(require('fs').readFileSync(f,'utf8'));c.plugins=c.plugins.filter(p=>!String(p.plugin||p).includes('gradle'));require('fs').writeFileSync(f,JSON.stringify(c,null,2))"`, set `NX_DAEMON=false NX_NO_CLOUD=true NX_TUI=false CI=true`, copy in only your changed files (plus whatever uncommitted changes of others your build needs). Clear export dirs with `find <dir> -mindepth 1 -maxdepth 1 -exec rm -rf {} +`.
- API tests need Postgres: use your own database `taleart_145_test` on the shared local Postgres container (TEST_DATABASE_URL); drop it when done.
- Run test AND lint for every project touched: `nx run-many -t test,lint -p api docs server-tales server-analytics <others>` plus `nx build docs`.
- `.env.example` is regenerated last (see deploy/contract/generate-env-example.mjs); regenerate docs data with `nx run docs:generate-docs-data`.
- Docs: update every docs page that marks process roles as planned (grep `planned` and `TALEART_MIGRATE`) to describe what now exists accurately; add a rolling-deploy runbook note (migrate-only task first, then web tasks with TALEART_MIGRATE=off; TALE_MEDIA_MIGRATION off-then-on). Amend spine AD-20 Rule text (TALEART_SWEEP dry-run default, scale profile sets on; schema-version and older-schema policy as in Design Notes).
- Specs: roles matrix, schema version older/newer/equal, flags applied in every role, sweeper dry-run vs on, advisory-lock exclusivity with two pools in one process, migrate-only exit 0.

## Review Triage Log (quick, 2026-11-28)
- medium, patch: TALEART_JOBS=off + MIGRATE=off never polled the schema, gate stayed closed -> polling whenever migrate is off. Fixed.
- medium, patch: retention no longer ran at start (R28) -> `atStart` flag; docs reworded. Fixed.
- low, patch: SCHEMA_VERSION pin comment/spine overstated -> reworded. Fixed.
- low, patch: "scale profile sets on" unbacked -> "a scale deployment sets". Fixed.
- low, rejected: jobs in flight not awaited at shutdown (noisy only; lock goes with session).
- low, rejected: MIGRATE=only validates unrelated settings (metrics etc.) first; operational wart.
