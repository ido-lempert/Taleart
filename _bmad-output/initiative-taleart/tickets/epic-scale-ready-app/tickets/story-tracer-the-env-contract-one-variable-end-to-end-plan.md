---
title: 'Tracer: the env contract, one variable end to end'
type: 'feature'
ticket: '1'
created: '2026-11-28'
status: 'built'
baseline_revision: '353cfe8543a7f9bb5133de867927cd76cb0fe266'
route: 'full'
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

**Problem:** About 25 environment variables are read in scattered places with five different parsing habits, and nothing lists them, so the app repo and a separate IaC repo cannot agree on them (spine AD-19).

**Approach:** One versioned contract file lists every variable the API, dashboard server and Compose use. A pure validator, called first in `start()`, checks the environment against it. Tests keep the code, the contract, Compose, `.env.example` and `.env.docker.example` in step.

**Decisions (owner, 2026-11-28: "continue by yourself" on the feature branch; my recommended picks taken):**
1. Invalid values are **strict**: a bad value of a known variable stops start with a message naming it; every value the code accepts today still works. Release notes say so.
2. `.env.docker.example` is checked for **names that exist in the contract and values that are valid**; quick-try overrides stay.

## Boundaries & Constraints

**Always:** an empty value means unset (Compose passes empty strings). Existing names, defaults, and every value the code accepts today keep working. Complex parsers (`TRUST_PROXY`, `DELIVERY_RATE_LIMIT_*`, `WEB_SDK_FILE`, `SDK_BUILDS_KEPT`, `TALE_TEST_ELEMENT_TYPES`) are reused by the validator, not copied into the contract. A secret's value is never printed. The contract is bundled with the API image.

**Never:** new variables, S3 or limiter settings; the docs variable table (14.13); the Node bump (14.16); a CI workflow; changing `deploy/` entrypoints' derivations; listing client-only variables (CLI `TALEART_TOKEN`, `TALEART_API_URL`, and so on) as API variables.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Defaults | no variables, or only the previous release's | starts as before; logs `env contract validated` with the contract version | none |
| Invalid known value | `DATABASE_POOL_MAX=abc`, `TALEART_MCP=maybe` | exit 1 before the pool opens | message names the variable and rule, never a secret's value |
| Unknown, declared prefix | `TALEART_TYPO=1` | starts; one warn naming it | none |
| Other names | `PATH`, `HOME`, `TALEART_TOKEN` (client-only, listed) | silent | none |
| Empty | `PORT=`, `TALEART_SECRET_KEY=` | treated as unset, default used | none |
| Compose drift | contract api variable missing in `docker-compose.yml`, or the reverse | `nx test api` fails naming it | n/a |
| New env read | source reads a name the contract lacks | `nx test api` fails naming it | n/a |

</frozen-after-approval>

## Code Map

- `apps/api/src/main.ts:37-58` -- `start()`: insert the validator call right after `assertEmojiCheckSupported()` (line 39), before the existing env reads (44-57) and `createPool()`; `log()` at 29-35 writes JSON lines; any throw reaches the `catch` at 224-227 (`process.exit(1)`). `element-types-config.spec.ts:49` text-matches this file: keep its order assertions passing.
- `apps/api/src/auth-config.ts`, `db.ts:17-20,89`, `element-types-config.ts`, `http/rate-limit.ts:222-280`, `http/sdk.router.ts:585-617`, `http/mcp.router.ts:40-47`, `libs/server/access/src/lib/secrets.ts:13` -- existing parsers and constants to call, not copy.
- `docker-compose.yml:31-47` -- api `environment`; dashboard and proxy get only `TALEART_URL`. `deploy/api-entrypoint.sh` derives `RP_ID`, `RP_ORIGIN`, `PUBLIC_API_URL`; `deploy/dashboard-entrypoint.sh` derives `NG_ALLOWED_HOSTS`; `deploy/docker-compose.external-proxy.yml` adds `TALEART_API_PORT`, `TALEART_DASHBOARD_PORT`.
- `.env.example` (API, hand-written; omits several variables), `.env.docker.example` (Compose quick-try).
- `libs/contract/project.json` target `generate` + `libs/contract/scripts/generate-openapi-json.mjs` -- generator pattern: an exported function, a committed output, a spec comparing them.
- `apps/api/vitest.config.mts` (`src/**/*.spec.ts`, `__dirname` works), `apps/api/project.json` (inferred `test`, depends on `build`; `check-sdk-assets` shows a node-script target); `main.ts:62` reads `frame-types` beside `__dirname`: the bundling precedent. `apps/api/tsconfig.json` has `resolveJsonModule`.
- `node_modules/yaml` is available for the Compose check. Defaults differ by layer (code, Dockerfile ENV, Compose): record them separately.

## Tasks & Acceptance

**Execution:**
- [ ] `deploy/contract/env-contract.json` -- contract: `contractVersion` `1.0.0`, `prefixes`, and per variable: name, type (`string|int|number|boolean|enum|list|custom`), `scope` (`api|dashboard|entrypoint|compose|test|client`), code/image/compose defaults, allowed values or range, `secret`, `derived`, description (today's `.env.example` prose) -- one source of truth
- [ ] `apps/api/src/env-contract.ts` -- pure `validateEnv(env, contract)` returning errors and warnings; empty is unset; `custom` types call the existing parsers in try/catch; messages never include a secret's value
- [ ] `apps/api/src/main.ts` -- call it first, `process.exit(1)`-path on errors, `log('warn')` per warning, one info line with the contract version
- [ ] `apps/api/project.json` -- bundle the contract JSON into the API build output, like `frame-types`
- [ ] `deploy/contract/generate-env-example.mjs` and an Nx target -- exported function writing `.env.example` from the contract
- [ ] `docker-compose.yml` -- pass every `api`-scope contract variable, empty-safe (`${X:-}`), keeping today's effective defaults
- [ ] `apps/api/src/env-contract.spec.ts` -- unit cases from the matrix; guard (scan `apps/api/src`, `libs/server`, `apps/dashboard/src/server.ts` for `env[...]`, `process.env.X`, `*_ENV = '...'`, `read('X'`, `positive('X'` and the reverse stale check); Compose-versus-contract check with `yaml`; committed `.env.example` equals generated; `.env.docker.example` names exist and values valid (per Open Question 2); an environment built from `.env.docker.example` validates clean
- [ ] `.env.example` -- regenerate; `.env.docker.example` -- unchanged unless the check finds a missing name

**Acceptance Criteria:**
- Given an invalid known value, when the API starts, then it exits 1 before opening the pool, naming the variable.
- Given an unknown `TALEART_`-prefixed name, when it starts, then it warns once and runs.
- Given Compose's empty strings, when it starts, then defaults apply and nothing errors.
- Given a new env read without a contract entry, when `nx test api` runs, then it fails naming it.
- Given the committed `.env.example`, when the generator runs, then the output is identical.

## Implementation Notes

## Plan Change Log

## Review Triage Log

Pass 1 (quick lens). Routing note: the Compose finding's root cause is the plan's task text, so strictly it is `bad_plan`; the fix is small and local to files this story created, so it is routed as `patch` (re-engage the implementer) to avoid reverting and re-deriving the whole change (owner: "continue by yourself").

| # | Finding | Verdict | Route | Evidence / action |
|---|---------|---------|-------|-------------------|
| 1 | Compose passes host-shell `NODE_ENV`, `PORT`, `MEDIA_DIR`, `SDK_BUILDS_DIR` (and entrypoint-derived `RP_*`, `PUBLIC_API_URL`) into the api container | high | patch | Image ENV (Dockerfile) always won before; a host `PORT=3000` breaks Caddy's `api:3333`. Contract marks them container-internal; Compose does not pass them |
| 2 | `int` rejects `20.0`, `1e1`, `0x14`, `+5`, `PORT=0`, whitespace-only | medium | patch | Today `Number()` accepts these; parse with `Number` and `Number.isInteger`, `PORT` min 0, trim before the empty check |
| 3 | `TALEART_SETUP_PASSWORD`/`SEED_DEMO` reject `TRUE`, `1`, `true ` | low | none (decision 1A) | Today these silently meant false; stopping start with a message is the owner-chosen strictness. Kept; release note needed (14.13) |
| 4 | `PROJECT_MEDIA_MAX_*` `number` type accepts fractions | false | reject | The code accepts finite values above 0, so fractions work today |
| 5 | Source-scan guard misses `env["X"]`, backticks, destructuring, `env.X`, lowercase `pm_id`, other dashboard files, `apps/api/scripts` | medium | patch | Add the shapes; add `pm_id` as a dashboard-scope entry; scan the dashboard server folder |
| 6 | AC9 text says "same default" | low | patch (ticket text) | Owner decision 2 narrowed it; the story text is updated by the PO |
| 7 | Contract JSON is not an Nx input of `api:build` | high | patch | A cached build restores a stale `env-contract.json`; add `{workspaceRoot}/deploy/contract/env-contract.json` as an input |
| 8 | `DATABASE_URL` empty is used as the connection string (`??`) while the contract says empty means unset | medium | patch | `db.ts:31` to treat empty as unset (`||`); add a test |
| 9 | Generated `.env.example` dropped explanation text; blank value where image default differs | medium | patch | Restore the dropped sentences in the contract descriptions; add a "Docker image default: X" comment line |
| 10 | Compose check weak: names outside api scope pass | low | patch | Fail when the api service passes a variable that is not api or entrypoint-free scope |
| 11 | Rate limit message names both variables loosely | low | reject | Fixed text names both variables and the rule; unlikely to confuse; fix would add branches |

## Design Notes

Contract entry sketch: `{"name":"DATABASE_POOL_MAX","type":"int","min":1,"scope":["api","compose"],"default":"20","secret":false,"description":"…"}`. Entrypoint-derived names (`RP_ID`, `RP_ORIGIN`, `PUBLIC_API_URL`, `NG_ALLOWED_HOSTS`) get `derived: true`; Compose-only (`POSTGRES_PASSWORD`, `TALEART_VERSION`, ports) get scope `compose`; client names (`TALEART_TOKEN` and the other four CLI variables) get scope `client` so they are known and silent.

## Verification

**Commands:**
- `npm exec nx test api` -- expected: all specs pass, including the new contract spec
- `npm exec nx build api` -- expected: build passes and the contract JSON is in `dist/apps/api`
- `docker compose --env-file .env.docker.example config` -- expected: the api service lists every api-scope variable
- `TALEART_MCP=maybe node dist/apps/api/main.js` -- expected: exit 1, message names `TALEART_MCP`

**Environment note:** a local git-ignored `pnpm-lock.yaml` at the repo root makes `npm exec nx` fail with a missing 'vite'/'webpack-cli'; it is not in a clean checkout. If it blocks you, run the commands above from a clean `git archive HEAD` export plus your working changes, in a temp directory outside the repo, and do not delete or edit that lockfile. Commit only your own files by explicit path (`.gitignore` and `skills-lock.json` have unrelated changes), as the repo owner, with no trailers or Co-Authored-By lines, on branch feat/scale-deployment.

## Verification Result (2026-11-28, from a clean `git archive HEAD` export, Node 24.22.3)

- `nx test api --skip-nx-cache`: 12 of 12 tasks passed, including the build and the database-backed suites.
- Start-up checks on the built bundle: `TALEART_MCP=maybe`, `DATABASE_POOL_MAX=abc` and `TALEART_SETUP_PASSWORD=TRUE` each exit 1 naming the variable; `TALEART_TYPO=1` logs one warning, then `env contract validated (version 1.0.0)`.
- `docker compose --env-file .env.docker.example config`: the api service passes only operator-facing variables (no NODE_ENV, PORT, MEDIA_DIR, SDK_BUILDS_DIR, RP_*, PUBLIC_API_URL).
- Not run: the dashboard end-to-end suite; a real `docker compose up`.
