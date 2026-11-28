---
title: 'Cache validators and streamed media'
type: 'feature'
ticket: '3'
created: '2026-11-28'
status: built
baseline_revision: 'c250a71af5ac702af3d77f24b0aa4bd4396a3c4b'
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

**Problem:** Every media route reads the whole file into memory (`storage.get`) before sending, public media always answers `public, no-cache`, and the delivery zone is always `private, no-cache`, so a CDN or large video cannot be served the way AD-22 and AD-23 require.

**Approach:** Serve media by streaming through the port (`stat`, ranged `getStream`), add `MEDIA_CACHE_SECONDS` and `DELIVERY_CACHE_SECONDS` (default 0 = today's headers) with the validator rules of AD-23, and record both variables in the env contract.

**Decisions (taken by the build agent, 2026-11-28, owner said "continue by yourself"; recommended picks):**
1. One shared streaming helper in `apps/api/src/http/media.ts` serves public media and the Management API media routes that buffer today (project media, covers, tale media). Fonts (small, `res.send`) keep `get` unless they already share the helper; headers of every route are unchanged when no window is set.
2. "Viewer identity" is the external user id header only. `Authorization` on the Delivery API carries the zone or site key, which is already in `Vary`, so a request with a key and no external user id may be cached `public`; a request with the external user id header stays `private, no-store`. Revocation of a key can therefore be seen for `DELIVERY_CACHE_SECONDS`, which the variable description names.
3. The zone "revision-based" ETag is Express's content ETag of the delivered body, which changes whenever any tale revision, placement, theme or schedule state in the answer changes; no separate counter exists, none is added.
4. The SDK bundle already answers `If-None-Match` from the in-memory file with no database access; the story pins that with a test rather than changing code. Its cache windows are not new variables.
5. Windows are passed to the routers as options (`AppDelivery.cacheSeconds`, a media option), read in `main.ts` from the environment by one small parser; invalid values are refused at start by the env contract (int >= 0).

## Boundaries & Constraints

**Always:** with neither variable set, every response header (Cache-Control, ETag, Accept-Ranges, Content-Range, status codes, 416 body) equals the previous release's. A 304 for public media only after the publication check (`findPublishedMedia`/`findPublishedFont`). Streams are closed on client abort. Missing object after a published row answers 404 `media_not_found`.

**Never:** an S3 adapter or touching `libs/server/storage` beyond reading it; buffering a whole file for media; caching Management API responses publicly; touching story 14.6 or 14.10 files; marking the ticket done.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Large media | published 5 MB+ file, no range | 200 streamed, `Content-Length` = size, never `get` | stream error destroys the response |
| Range | `bytes=2-4`, open-ended, unsatisfiable | 206 with `Content-Range`; 416 `bytes */size`; malformed or multiple ranges give 200 whole | none |
| Conditional, published | matching `If-None-Match` | 304, no read of the object | none |
| Conditional, unpublished | matching `If-None-Match` for unpublished/replaced key | 404 `media_not_found`, never 304 | none |
| Published row, file gone | `stat` null | 404, no ETag or Cache-Control left on it | none |
| MEDIA_CACHE_SECONDS=N>0 | published media | `Cache-Control: public, max-age=N, stale-while-revalidate=N` | none |
| Unset / 0 | any | `public, no-cache` as before | none |
| SDK bundle conditional | matching ETag (plain and `-gz`) | 304 with no pool or database call | none |
| Zone, N>0, no external id | key only | `public, max-age=N`, body-hash ETag, 304 on match | none |
| Zone, N>0, external id header | any | `private, no-store`, no ETag | none |
| Zone, unset | any | `private, no-cache` as before | none |
| Bad variable | `MEDIA_CACHE_SECONDS=-1` or `abc` | env contract refuses start naming it | contract error |

</frozen-after-approval>

## Code Map

- `apps/api/src/http/media.ts` -- `sendMediaBytes` (buffer; keep for fonts/other if still used), `etagMatches`; add `sendMediaStream(req, res, storage, key)` (stat, `req.range(size)`, `getStream`, pipeline, HEAD handling).
- `apps/api/src/http/public-media.router.ts` -- publication check, ETag `"key"`, 304 after check, `get` -> stream; takes `{ cacheSeconds }` option for Cache-Control.
- `apps/api/src/http/project-media.router.ts:226-242`, `covers.router.ts:86-99`, `tales.router.ts:303-314` -- Management media routes that buffer; switch to the helper, headers unchanged.
- `apps/api/src/http/delivery.router.ts:240-256` -- zone Cache-Control; `DeliveryOptions.cacheSeconds`. `apps/api/src/http/sdk.router.ts:451-480` -- `sendBundle` already database-free; test only.
- `apps/api/src/app.ts` (shared, small insertions): `AppDelivery.cacheSeconds`, pass to `deliveryRouter`; public media options at line ~274. `apps/api/src/main.ts` (shared): read both variables, pass them, log line.
- `deploy/contract/env-contract.json` (shared): two entries after `SDK_BUILDS_KEPT`-style (type int, min 0, scope api+compose, defaults code/compose "0"); `docker-compose.yml` passthrough lines and `.env.docker.example` if the env contract spec requires them; `.env.example` regenerated last via `deploy/contract/generate-env-example.mjs`; `deploy/README.md` variable table rows.
- Specs: `apps/api/src/app.spec.ts` (public media and delivery sections), `sdk.router.spec.ts`, `env-contract.spec.ts`.

## Tasks & Acceptance

**Execution:**
- [ ] `media.ts` + the four routers -- stream media, helper unit-tested incl. HEAD, ranges, abort -- R29
- [ ] `public-media.router.ts`, `delivery.router.ts`, `app.ts`, `main.ts` -- windows and validators -- R30
- [ ] env contract, compose, `.env.docker.example`, `.env.example`, `deploy/README.md` -- new variables -- R28
- [ ] specs for every matrix row (a stub storage whose `get` throws proves no buffering; unpublished conditional gives 404)

**Acceptance Criteria:**
- Given no variable set, when the existing api suite runs, then it passes unchanged and headers equal the previous release's.
- Given either variable set, when the matching route answers, then the headers change as in the matrix and the contract and docs name the longest stale time.

## Implementation Notes
Built by an implementation subagent on 2026-11-28; review patches applied by the build agent (stale comment, `.env.docker.example` wording, public media 500 no longer carries the media Cache-Control and ETag). Verified in a clean export: `api` test and lint pass. `server-storage:lint` fails at HEAD on missing `@aws-sdk` entries in `libs/server/storage/package.json` (story 14.6, not touched here).

## Plan Change Log

## Review Triage Log

Pass 1 (quick, 2026-11-28): high 0, medium 1, low 2, false 2, rejected-low 4.

| Finding | Verdict | Route | Evidence / action |
|---|---|---|---|
| Diff carries event-sink and S3 hunks | false | none | They are stories 14.10/14.6 hunks in shared files; this story commits only its own hunks. |
| Stale comment above `Vary` in delivery router | low | patch | Reworded: private unless DELIVERY_CACHE_SECONDS allows sharing. |
| SDK bundle 304 row not pinned | false | none | `sdkRouter(files, url, sdk)` takes no pool or database; `sdk.router.spec.ts` 304 tests (plain and `-gz`, lines ~82, ~150) already cover it. |
| `.env.docker.example` omits 30 s and stale cases | low | patch | Comment now names twice MEDIA_CACHE_SECONDS plus 30 s and the zone stale cases. `.env.example` regenerated last by the build agent. |
| Throw after headers set carries `public, max-age` on a 500 | medium | patch | `publicMediaRouter` catch now removes Cache-Control and ETag when headers are not sent. |
| 416 keeps public Cache-Control with a window | low | rejected | Same as previous release's behaviour; fix adds branching for an unlikely case. |
| `etagMatches` widens 304 to lists and `W/` | low | rejected | RFC-correct and benign, applied only after the publication check. |
| `mockRestore` not in `finally` in app.spec | low | rejected | Test hygiene, unlikely to matter. |

## Verification

**Commands:**
- clean `git archive` export with changed files: `npm exec nx run-many -t test,lint -p api,server-storage` -- expected: all pass (TEST_DATABASE_URL on `taleart_143_test`)

**Working constraints (same working tree as stories 14.6 and 14.10, branch feat/scale-deployment, stay on it):**
- Edit shared files (`deploy/contract/env-contract.json`, `.env.example`, `apps/api/src/main.ts`, `apps/api/src/app.ts`) with small targeted insertions only, never rewrite or reformat them. Do not touch `libs/server/storage` sources, `libs/server/analytics`, or the S3 adapter. Do NOT commit; do not stage; leave git alone (the build agent commits). Do not regenerate `.env.example`; the build agent does it last.
- Local `npm exec nx` fails (git-ignored root pnpm-lock.yaml; do not touch it). Verify from a clean export: `git archive HEAD` into `/Users/idolempert/.claude/jobs/603f0458/tmp/s143/`, symlink `node_modules`, strip the gradle plugin from the export's `nx.json` (as the Dockerfile does), copy ONLY your changed files in, run with `NX_DAEMON=false NX_NO_CLOUD=true NX_TUI=false CI=true npm exec nx run-many -t test,lint -p api`. API tests need Postgres: `TEST_DATABASE_URL=postgres://taleart:taleart@localhost:5432/taleart_143_test` (create that database on the local container `taleart-pg`; drop it when done). A one-off timeout in demo-seed.spec.ts under load: re-run it alone.
- No attribution trailers anywhere.
