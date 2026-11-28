---
title: 'Docs generator and the scale guide (14.13)'
type: 'feature'
ticket: '13'
created: '2026-11-28'
status: 'built'
baseline_revision: 'b7fde2621dfd36b2ac39e52afed2db185aaff2fd'
route: 'full'
route_source: 'auto'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: [quick]
review_loop_iteration: 0
context:
  - '{project-root}/_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The docs variable table is typed by hand and can drift from `deploy/contract/env-contract.json`. Nothing stops a price or capacity figure from being published without provenance, and the docs have no scale guide, profile comparison or operator release notes (R27, R36).

**Approach:** Generate the variable table (committed generated file plus a test that fails on any difference) and a validated facts data file from the contract and from `profile-facts.json` files, in a docs build step that fails on a figure missing region, date, Amazon link or benchmark run id. Add three pages in the docs' plain style: scale guide, profile comparison (price and capacity cells come only from facts files, otherwise "Not measured yet"), operator release notes.

## Boundaries & Constraints

**Always:** The docs build never contains a price or capacity number that does not come from a validated facts file. With no facts files the build passes and publishes no figures. Every variable of `.env.docker.example` still appears once as `tr[data-env]` on the Docker page. Pages are plain, with reference tables (`.table-wrap` region + table), prose in English, registered in `DOCS_PAGES`, searchable, with ids on h2s. Facts validate against `deploy/contract/schemas/profile-facts.schema.json` with Ajv 2020 and `date`/`date-time` formats registered; benchmark run ids must exist in a bench result (validated against `bench-result.schema.json`) in the documented folder. Amazon links: host amazon.com or amazonaws.com (also checked by URL parse, not only the schema pattern).

**Never:** Touch `apps/api`, `apps/bench`, other agents' hunks of the shared files, or the `pnpm-lock.yaml`. Type or invent any price, capacity, instance size or Free Tier amount. Add cloud code or IaC. Claim `LIMITER_STORE` or process roles are built: both are marked planned (stories 14.5 and the limiter story). No UI screenshots (no UI in this epic).

## Decisions (2026-11-28, taken without a human, recommended option each)

- Docs conventions need no image per page (pages such as Docker use tables only); the scale pages use tables, and a small text diagram only if existing pages use one. No screenshots added; the ticket's "current screenshots" line cannot apply because this epic adds no UI.
- Facts folder: `apps/docs/src/content/profile-facts/*.json` (one file per profile, empty today with a README-free `.gitkeep`). Bench results the facts cite: `apps/docs/src/content/bench-results/*.json`, also empty today.
- The generator writes committed TypeScript data files next to the pages (`env-table.generated.ts`, `profile-facts.generated.ts`) like `sdk-budget.generated.ts`; a spec regenerates in memory and fails on any difference. The `build` target depends on a `generate-docs-data` target that regenerates and fails the build on bad facts.
- The docs scripts own their Ajv validators (no import from `apps/bench`).
- The Docker page table becomes generated from contract variables whose scope includes `compose` (the set of `.env.docker.example`), columns Variable, Type, Default, Allowed values, Scope, Secret, Meaning, keeping `id="env-table"`, `data-env`, the surrounding prose and the table-wrap look. `deploy/README.md` gets a note that the docs table is generated; its own table (if any) is not duplicated by hand.
- Free Tier: described as a credit-based plan, to be verified on the date of use, linked to https://aws.amazon.com/free/faqs/.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| No facts files | empty folder | build passes; comparison page shows "Not measured yet" for every price and capacity cell | none |
| Valid facts + bench result | facts file with all fields, run id present in a bench result | figures rendered with region, date, source link, run id | none |
| Price line without region/date/reference/freeTier | schema violation | generator exits non-zero naming file and path | build fails |
| Capacity without benchmarkRunId, or run id not in any bench result | | generator exits non-zero naming the id | build fails |
| Non-Amazon link | `https://example.com/` or `https://amazon.com.evil.com/` | rejected | build fails |
| Bad JSON / invalid bench result | | rejected naming file | build fails |
| Contract changed, generated file stale | | spec fails with a hint to run `nx run docs:generate-docs-data` | test fails |

</frozen-after-approval>

## Code Map

- `deploy/contract/env-contract.json` -- variables: name, type, scope[], secret, defaults{code,image,compose}, values (enum), min/max, description (may hold `\n`), derived, composePass. Read only.
- `apps/docs/src/app/pages/docker.ts` -- table at lines ~123-147 (`#env-table`, `tr[data-env]`); 14.4 may add rows concurrently: re-read before editing, replace the whole hand-written tbody with the generated rows, mention that the table is generated from the contract.
- `apps/docs/src/app/pages/docker.spec.ts` -- the existing every-variable test; must keep passing.
- `apps/docs/src/app/pages/sdk-budget.generated.ts` and `web-performance.spec.ts` -- precedent for a generated TS data file and a spec on it.
- `apps/docs/scripts/build-search-index.mjs` (+ `.d.mts`) and `search-index.spec.ts` -- precedent for an mjs script imported by a spec; the index reads page templates through `DOCS_PAGES`.
- `apps/docs/src/app/app.routes.ts` -- `DOCS_PAGES` and `DOCS_GROUPS`; add pages to Installation (scale guide, profile comparison) and Reference (operator release notes). Page `file` names drive the search index.
- `apps/docs/project.json` -- `build` dependsOn; add `generate-docs-data` target (run-commands, cache false) and add it to build dependsOn; test inputs must include the contract, schemas and content folders.
- `deploy/contract/schemas/profile-facts.schema.json`, `bench-result.schema.json`; `apps/bench/src/schemas.mjs` shows the Ajv format registration (read only; do not import).
- `ajv` is already a root dependency (`ajv/dist/2020.js`).
- Facts for pages: spine AD-26/AD-27 (profiles, free-tier wording), epic file, plans of stories 14.x beside this plan (adapter switches, limiter, cache, event sink behaviour: read the stories' code and plans for exact wording, do not guess).

## Tasks & Acceptance

**Execution:**
- [ ] `apps/docs/scripts/docs-data.mjs` (+ `docs-data.d.mts`) -- pure functions: `envTableRows(contract)`, `renderEnvTableTs(contract)`, `loadFacts(factsDir, benchDir, schemaDir)` returning `{profiles, errors}`, `renderFactsTs(...)`, Ajv validators with formats; CLI that writes both generated files and exits 1 on any error -- the generator and the gate
- [ ] `apps/docs/scripts/generate-docs-data.mjs` -- CLI wrapper (or the CLI inside docs-data.mjs guarded by main check)
- [ ] `apps/docs/src/app/pages/env-table.generated.ts`, `profile-facts.generated.ts` -- committed generated output (facts empty)
- [ ] `apps/docs/src/content/profile-facts/.gitkeep`, `apps/docs/src/content/bench-results/.gitkeep` -- the documented folders
- [ ] `apps/docs/src/app/pages/docker.ts` -- table from generated rows (`@for`), keep look and ids
- [ ] `apps/docs/src/app/pages/scale-guide.ts`, `profile-comparison.ts`, `operator-release-notes.ts` -- the three pages with reference tables; comparison cells from `PROFILE_FACTS`, "Not measured yet" when absent; scale guide covers: when to scale, two profiles, adapter switches table (MEDIA_STORAGE, EVENT_SINK, cache windows, LIMITER_STORE planned), process roles planned (14.5), on-prem unchanged, free-tier caveat; release notes cover strict env validation, sign-in limiter wording, cache windows' stale times, buffered events' loss bound, with the contract version
- [ ] `apps/docs/src/app/app.routes.ts`, `app.routes.server.ts` (if pages are listed there) -- register pages
- [ ] `apps/docs/src/app/docs-data.spec.ts` -- generated files equal fresh output; gate fixture tests (every matrix row, fixtures built in a temp dir); a check that the three pages contain no `$`-amount or req/s number when `PROFILE_FACTS` is empty; docker page table equals contract compose variables
- [ ] `apps/docs/project.json` -- target `generate-docs-data`, build dependsOn, test inputs
- [ ] `deploy/README.md` -- note the docs table is generated; add the docs folder for facts to a short "Facts for the docs" paragraph

**Acceptance Criteria:**
- Given no facts files, when the docs build runs, then it passes and no price or capacity number is published; the comparison page says "Not measured yet".
- Given a facts file missing any of region, date verified, Amazon link (price line) or benchmark run id (capacity), when the generator runs, then it exits non-zero naming the problem; a complete fixture passes and renders.
- Given the contract changes without regenerating, then the spec fails.
- Given the docs tests, lint and build, then all pass; the Docker page still lists each `.env.docker.example` variable once.

## Implementation Notes

Implemented by a subagent; docs project only. Table scope widened to scope compose or composePass (14.4's variables are in .env.docker.example). Ajv strictRequired off (bench schema uses if/then). The committed env-table.generated.ts matches the committed contract (1.1.0); whoever commits a contract change must run `nx run docs:generate-docs-data`.

## Plan Change Log

## Review Triage Log

Quick review, 9 findings: 3 medium, 2 low patched, 1 medium and 1 low deferred, 2 rejected.
- Default column said Empty where code default exists -- medium -- patch (code default shown) -- done.
- Allowed values Any for custom/string -- medium -- patch (See the meaning / Text) -- done.
- Lost Required column -- medium -- patch (prose names the required variables, None means no default) -- done.
- Unbuilt IaC stated as fact -- medium -- patch (reworded as designed/planned) -- done.
- Generated rows not searchable (indexer drops bound text) -- low -- defer; same limit as the performance page.
- Facts not cross-checked with the bench result value/profile -- low/medium -- defer; the ticket requires only that the run id exists.
- Spec tied to empty facts -- low -- rejected, by design.
- Docker page other-story hunks -- false, not this change.
- Amazon subdomains accepted -- low -- rejected, the ticket sets the host rule.

## Verification

Working-tree rules: other agents edit `apps/api`, `apps/bench`, `deploy/contract/env-contract.json`, `.env.example` and `apps/docs/src/app/pages/docker.ts` at the same time; re-read before editing, touch only your hunks, do not commit (the caller commits). Local `npm exec nx` fails (git-ignored pnpm-lock.yaml at the root: do not touch it). Verify from a clean export: `git archive HEAD` into a unique dir under `$CLAUDE_JOB_DIR/tmp`, symlink `node_modules`, strip the gradle plugin from the export's `nx.json` with `node -e "const f='nx.json',c=JSON.parse(require('fs').readFileSync(f,'utf8'));c.plugins=c.plugins.filter(p=>!String(p.plugin||p).includes('gradle'));require('fs').writeFileSync(f,JSON.stringify(c,null,2))"`, copy only your changed files in, set `NX_DAEMON=false NX_NO_CLOUD=true NX_TUI=false CI=true`; clear dirs with `find <dir> -mindepth 1 -maxdepth 1 -exec rm -rf {} +`. Run test AND lint for every project touched, plus `nx build docs`.

**Commands:**
- From a clean export (see house rules): `nx run-many -t test,lint -p docs api bench contract` -- expected: pass; `nx run docs:generate-docs-data` and `nx build docs` -- expected: pass with the gate running; fixture run with a bad facts file fails.
