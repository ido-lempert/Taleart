---
title: 'Operability baseline'
type: 'feature'
ticket: '4'
created: '2026-11-28'
status: built
baseline_revision: 'b7fde2621dfd36b2ac39e52afed2db185aaff2fd'
route: 'full'
route_source: 'auto'
risk: 'high'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context:
  - '/_bmad-output/initiative-taleart/architecture-scale-deployment/architecture-scale-deployment.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** An instance behind a load balancer has no readiness answer, no request trail, no metrics, and a shutdown that open MCP SSE streams can stall past the deadline; pool size and database TLS are not documented or settable by contract (R32, spine AD-25).

**Approach:** Add `/api/v1/ready`, a request id and access log middleware, opt-in token-protected `/metrics`, MCP stream closing on SIGTERM and `DATABASE_SSL_CA`, all with defaults that leave an install without new variables unchanged except the new endpoint and added log lines (R28).

## Boundaries & Constraints

**Always:**
- `/api/v1/health` stays liveness with no dependency. `/api/v1/ready`: database `SELECT 1` and storage probe `storage.stat(<missing key>)` (null is healthy, a throw is unavailable); 503 with `{status:'unavailable', checks:{database,storage}}` naming which failed, 200 `{status:'ok'}` otherwise. Leave one clearly named, extensible list of checks where story 14.5 adds the schema-version check. Both paths are pinned in the env contract in an `endpoints` section; the contract validator and its spec accept it.
- Request id: accept `X-Request-Id` if it matches `^[A-Za-z0-9._-]{1,128}$`, else generate (`crypto.randomUUID`); set the response header; the id is in every log line of that request including error-handler logs (use AsyncLocalStorage so the shared `log` style picks it up as `requestId`). Logging outside a request is unchanged.
- One JSON access-log line per request on response finish: `{level:'info', msg:'request', requestId, method, route (the Express route pattern, e.g. `/api/v1/zones/:zoneId`; `unmatched` when none), status, durationMs}`. Default ON (R28 says added lines are allowed). Never log query strings, Authorization or tokens. Not logged for `/api/v1/health`, `/api/v1/ready` and `/metrics` to keep probe noise out. Existing tests must stay green; no off switch unless a test needs one (record the decision if added).
- `/metrics` exists only with `TALEART_METRICS=on`; it then needs `Authorization: Bearer <TALEART_METRICS_TOKEN>` (constant-time compare, 401 otherwise); `on` with no token set stops start with a message naming the variable. Off: the path answers the normal 404. Use `prom-client` (verified current 15.1.3, node >=20, fits 24.22.3): a registry per app instance (not the global default registry, so tests can build many apps), `collectDefaultMetrics` into it, a request counter and a duration histogram labelled by route pattern, method and status class (`2xx`), and pool gauges (total, idle, waiting) read from the `pg.Pool` at scrape. Content-Type from the registry. The token is never logged and the variable is `secret: true`.
- SIGTERM: stop accepting, close open MCP SSE streams (expose a close-all from `mcpRouter`, reachable from `main.ts` without changing `createApp`'s positional signature, e.g. via an optional hooks object in the last options or a property on the returned app), then `server.close`, so exit is 0 inside `SHUTDOWN_DEADLINE_MS` with an open stream. The shutdown must not hang for a stream; add a spec that proves it with a real open `/sse` connection.
- `createPool` in `apps/api/src/db.ts`: TLS from `DATABASE_URL` `sslmode` (pg already honours it; keep) plus optional `DATABASE_SSL_CA` (a file path if the file exists, else a PEM string beginning `-----BEGIN`), passed as `ssl.ca` while keeping the verify behaviour implied by sslmode; an unreadable path or a value that is neither stops start with a message naming the variable. Unset: the pool is built exactly as before.
- New variables in `deploy/contract/env-contract.json` (bump `contractVersion` to 1.2.0): `TALEART_METRICS` (enum off/on, default off), `TALEART_METRICS_TOKEN` (string, secret), `DATABASE_SSL_CA` (string), each scope `api`, `composePass` true, with descriptions. `DATABASE_POOL_MAX`'s description gets the sum rule (instances x pool max <= database `max_connections` less admin and migration connections). Pass them through `docker-compose.yml` (empty-safe `${NAME:-}`), add rows to the variable table in `apps/docs/src/app/pages/docker.ts` and, since operator-facing, to `.env.docker.example`; add them to `deploy/README.md` table. Regenerate `.env.example` last, just before committing (`node deploy/contract/generate-env-example.mjs`).
- Docs: an operator section in `apps/docs/src/app/pages/docker.ts` (extend the existing "Logs and health" section or a new h2 beside it) covering readiness vs health, request ids and the proxy header, the access-log fields, metrics (enable, token, scrape config sample, metric names), shutdown (20 s deadline, MCP streams closed), database TLS and the pool sum rule. No screenshots (no UI change).

**Never:**
- The schema-version readiness check (story 14.5), the docs variable-table generator (14.13), `apps/bench` (14.17), cloud code, changes to existing response shapes or headers beyond `X-Request-Id`.
- Touching files of the other agents building stories 14.13 and 14.17 (apps/docs generator and gate, docs pages other than the docker page, apps/bench). Shared files (`deploy/contract/env-contract.json`, `.env.example`, `docker-compose.yml`, `apps/api/src/main.ts`, `apps/api/src/app.ts`, `package.json`, `package-lock.json`, `apps/docs/src/app/pages/docker.ts`) take small targeted insertions only, never a rewrite or reformat; re-read right before editing.
- Committing (the main agent commits), `git add -A`, switching branches, worktrees, skipping hooks.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Ready | database and storage up | 200 `{status:'ok'}` | none |
| Database down | `SELECT 1` rejects | 503, `checks.database` failed; `/health` still 200 | check error logged with the request id, not sent |
| Storage down | `stat` throws | 503, `checks.storage` failed | same |
| Missing key | `stat` returns null | counts as healthy | none |
| Id from proxy | `X-Request-Id: abc-123` | echoed; in every log line of the request | none |
| Bad id | 300 chars or spaces or CRLF | replaced by a generated id | none |
| Error in request | handler throws | the `unhandled error` log line carries the id; one access line with 500 | none |
| Metrics off | no variable | `/metrics` answers 404 | none |
| Metrics on | right / wrong / no token | 200 Prometheus text / 401 / 401 | the token is never in a log |
| Metrics on, no token | start | refuses to start naming `TALEART_METRICS_TOKEN` | none |
| SIGTERM with open SSE | an MCP stream open | the stream is ended, process exits 0 before the deadline | deadline path unchanged |
| TLS CA | `DATABASE_SSL_CA` path or PEM | pool gets `ssl.ca` | bad value stops start naming the variable |
| Defaults | no new variable | behaviour as before plus the new endpoint, header and access lines | none |

</frozen-after-approval>

## Code Map

- `apps/api/src/app.ts` -- `createApp`: `v1.get('/health')` sits right after the CORS middleware; add the request-id/access-log/metrics middleware first (before the JSON parser), `/ready` beside `/health`, `/metrics` on `app` (not under `/api/v1`, before `notFoundHandler`). `errorHandler` and `notFoundHandler` come from `http/errors.ts`.
- `apps/api/src/http/errors.ts` -- the `unhandled error` `console.log` at the end of `errorHandler`; must carry the request id.
- `apps/api/src/main.ts` -- local `log()` (JSON to stdout, `{level,msg,error}`); shutdown block at the end (`SHUTDOWN_DEADLINE_MS`, `server.close`, `closeIdleConnections`); `createPool()` call; validates env against the contract before anything. `createApp` args end with the `mcp` options object.
- `apps/api/src/http/mcp.router.ts` -- `sessions` Map of `{transport, authorization}`; `/sse` registers `res.on('close')`; the SSE transport owns `res`, so closing a session means `transport.close()` or `res.end()`.
- `apps/api/src/db.ts` -- `createPool` (pool error listener logs JSON), `databasePoolMax`.
- `apps/api/src/env-contract.ts` / `env-contract.spec.ts` -- `EnvContract` interface (add optional `endpoints`), `validateEnv`; the spec cross-checks contract against code, compose, docs and `.env.example`; a custom checker table exists (`CUSTOM`) for variables needing code parsers (use it for `DATABASE_SSL_CA` if validation at start is wanted).
- `libs/server/storage/src/lib/media-storage.ts` -- `MediaStorage.stat(key)` returns `StoredObjectInfo | null`.
- `deploy/contract/env-contract.json`, `deploy/contract/generate-env-example.mjs`, `.env.example`, `.env.docker.example`, `docker-compose.yml`, `deploy/README.md` -- contract and its generated or checked copies.
- `apps/docs/src/app/pages/docker.ts` (table `#env-table`, rows `data-env`, section `#logs-and-health`) and `docker.spec.ts` -- docs page and its test.
- New: `apps/api/src/http/request-context.ts` (AsyncLocalStorage, id parsing, middleware, shared `logLine`), `apps/api/src/http/ready.ts`, `apps/api/src/http/metrics.ts`, with specs. `http/media.spec.ts`-style supertest/`app.listen` specs show how apps are tested with a real Postgres (`TEST_DATABASE_URL`).

## Tasks & Acceptance

**Execution:**
- [ ] `apps/api/src/http/request-context.ts` -- request id middleware, AsyncLocalStorage, one `log` writer that adds `requestId` when inside a request, access-log line -- one request trail
- [ ] `apps/api/src/http/errors.ts`, `apps/api/src/main.ts`, `apps/api/src/db.ts` -- route their log lines through the shared writer so the id appears; `db.ts` adds `DATABASE_SSL_CA`
- [ ] `apps/api/src/http/ready.ts`, `apps/api/src/app.ts` -- `/ready` with a check list (database, storage; marked place for 14.5)
- [ ] `apps/api/src/http/metrics.ts`, `apps/api/src/app.ts`, `apps/api/src/main.ts` -- prom-client, per-app registry, token, start refusal; add `prom-client` to `package.json` with a lockfile update by targeted `npm install --package-lock-only`-style minimal change
- [ ] `apps/api/src/http/mcp.router.ts`, `apps/api/src/main.ts` -- close-all of MCP streams ahead of `server.close`
- [ ] `deploy/contract/env-contract.json`, `apps/api/src/env-contract.ts` and spec, `docker-compose.yml`, `.env.docker.example`, `deploy/README.md`, `apps/docs/src/app/pages/docker.ts`, `.env.example` -- contract entries, `endpoints` section, pass-through, docs section and rows
- [ ] specs for every matrix row (readiness with a failing pool and a failing storage stub; id echo, bad id, log capture with the id in an error log; metrics on/off/token; SIGTERM stream close; contract endpoints)

**Acceptance Criteria:**
- Given the database stopped, when `/api/v1/ready` and `/api/v1/health` are requested, then ready is 503 and health is 200.
- Given a request with or without `X-Request-Id`, then the response carries the id and every log line of that request carries it, error logs included.
- Given an open MCP SSE stream, when SIGTERM arrives, then the process exits 0 inside the deadline.
- Given no new variable, when the existing suites run, then they pass unchanged and `.env.example` equals the regenerated one.

## Implementation Notes

Implemented by a coding subagent; review patches applied by the main agent. New files: `http/request-context.ts`, `ready.ts`, `metrics.ts`, `shutdown.ts` (the shutdown sequence extracted from `main.ts` so it is testable) and specs. `createApp` gained one trailing optional `operability` parameter; MCP stream closing is reached through `app.locals` (`closeMcpStreams(app)`). `/ready` checks have a 3 s timeout each and a marked slot for story 14.5. `prom-client` 15.1.3 is flagged deprecated on npm in favour of `@prometheus-io/client`; kept as the plan specified, to revisit. `/ready` and `/metrics` are not in the OpenAPI document. The docs variable table (`env-table.generated.ts`) was regenerated. Not run: a real SIGTERM against the built `main.js`.

## Plan Change Log

## Review Triage Log

Quick review (one independent reader, 2026-11-28): 8 findings.
- medium, patch: request id lost after the body parser on requests with a body (AsyncLocalStorage). Patched with `restoreRequestContext` after the parsers and a POST spec.
- low, patch: the access line took the id implicitly (now explicit); trailing-slash probe paths were logged (normalised); specs added for a bad header over HTTP and the `closeMcpStreams` wiring.
- low, kept: `deploy/README.md` section reorder repairs a split table.
- low, kept: deprecated prom-client, recorded above.
- low, deferred: a stalled SSE socket is not force-closed, so shutdown could hit the deadline (exit 1); Compose has no `stop_grace_period` above its 10 s default.
- low, accepted: a matched-then-404 request reports the last matched route.

## Verification

**Commands:**
- Verify from a clean `git archive HEAD` export under `$CLAUDE_JOB_DIR/tmp` (unique directory name) with `node_modules` symlinked, the gradle plugin stripped from the export's `nx.json` (`node -e "const f='nx.json',c=JSON.parse(require('fs').readFileSync(f,'utf8'));c.plugins=c.plugins.filter(p=>!String(p.plugin||p).includes('gradle'));require('fs').writeFileSync(f,JSON.stringify(c,null,2))"`), `NX_DAEMON=false NX_NO_CLOUD=true NX_TUI=false CI=true`, and only the changed files copied in; clear the export with `find <dir> -mindepth 1 -maxdepth 1 -exec rm -rf {} +`. Local `npm exec nx` in the repo fails because of the git-ignored `pnpm-lock.yaml` (do not delete or edit it).
- `npm exec nx run-many -t test,lint -p api docs <every other project touched>` -- expected: all green (demo-seed.spec.ts has a 120 s afterAll; re-run alone on a timeout).
- API tests need Postgres: use your own database `taleart_144_test` on the shared local Postgres container (`TEST_DATABASE_URL`); drop it when done.

## Decisions (autonomous run, 2026-11-28)

- No off switch for the access log: default ON adds lines only; none of the existing specs read stdout. Revisit if a test breaks.
- Probe paths (`/health`, `/ready`, `/metrics`) are not access-logged, to keep load balancer probes out of the trail; they still get a request id and count in metrics.
- Storage probe is `stat` of a fixed missing key, which is null on both adapters and needs no write.
- `prom-client` 15.1.3 (npm latest, node >=20) is used over a hand-written text writer.
- Contract version 1.1.0 to 1.2.0 (additive).
