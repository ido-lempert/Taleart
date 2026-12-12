---
title: 'WebMCP tools on the docs and the dashboard'
type: 'feature'
ticket: ''
created: '2026-12-12'
status: 'built'
baseline_revision: 'e752c4a1'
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

**Problem:** A browser AI agent that opens the TaleArt docs or dashboard has to scrape the page or guess at buttons. WebMCP (`navigator.modelContext`) lets a page offer typed tools to such an agent, and neither app does.

**Approach:** One small shared helper registers tools when the browser supports WebMCP and does nothing otherwise. The docs offer read-only tools (search, list pages, read a page). The dashboard offers tools that read what the signed-in user can already see, move around the app, and make a small set of changes (create and update a zone) only after the user confirms in the page.

## Boundaries & Constraints

**Always:** Feature-detect `navigator.modelContext`; with no support the apps behave exactly as today. Register in the browser only (never during the prerender). Tools return JSON text and never throw to the agent: failures come back as an error result. Dashboard tools reuse `DashboardStore`/`AuthStore` and the user's own session, so they can never see more than the signed-in user.

**Decision (human):** Dashboard agents may change things, but every write tool first asks the user to confirm in an in-page dialog showing exactly what will change (WebMCP `requestUserInteraction`), and runs only on approval. Write tools respect `store.can` and the selected project.

**Never:** No server changes, no new API endpoints, no polyfill, no secrets or tokens in tool results (API tokens, password-reset links, sign-in data). No tool bypasses a role check (`store.can`).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Docs search | `search_docs {query:"zone key"}` | Up to 10 hits: page title, path, section, anchor, snippet text, page URL | Index fetch fails: error result "search index unavailable" |
| Docs page | `get_page {path:"concepts"}` | Markdown twin text of the page | Unknown path: error result listing valid paths |
| No WebMCP | Browser without `modelContext` | No tools, no console errors | None needed |
| Dashboard signed out | Sign-in route | Only `get_session` and `navigate` are listed; data tools absent | Data tool called after sign-out: error "not signed in" |
| Dashboard list | `list_zones {}` | Zones of the selected project: id, name, slug, frame type | API down: error result |
| Write confirmed | `create_zone {name,slug?}` and user accepts | Zone created via `store.createZone`; result has its id | Refused or dismissed: error result "user declined", nothing changes |
| Write not allowed | Viewer role calls `create_zone` | Error result naming the role needed (`store.roleNeeded`), no dialog | Same |
| Navigate | `navigate {to:"zones/ID"}` | Router goes there; result is the new URL | Path not in the route allow-list: error result |

</frozen-after-approval>

## Code Map

- `libs/web-mcp/src/index.ts` -- NEW. `registerWebMcpTools(tools): () => void`; typed `WebMcpTool`; ambient `Navigator.modelContext` types. Imported as `@taleart/web-mcp` (add to `tsconfig.base.json` paths like `@taleart/contract`).
- `apps/docs/src/app/search.ts` -- reuse `prepareIndex`, `search`, `snippet`; index is `search-index.json` fetched relative to `document.baseURI` (see `search-dialog.ts` ~line 339).
- `apps/docs/src/app/app.routes.ts` -- `DOCS_PAGES` (path, title, description, group) backs `list_pages`; `SITE_ORIGIN`.
- `apps/docs/src/app/page-head.ts` -- `markdownUrl(path)` for the Markdown twin `get_page` fetches.
- `apps/docs/src/app/app.ts`, `app.config.ts` -- registration hook (browser only, after hydration).
- `apps/dashboard/src/app/dashboard.store.ts` -- `zones`, `projects`, `selectedProject`, `taleGroupsOf`, `can`, `refresh()`; `auth.ts` `AuthStore` (`user`, `state`); `app.routes.ts` route list for the `navigate` allow-list.
- Do not change: API, `libs/web-sdk`, the existing MCP router in `apps/api`.

## Tasks & Acceptance

**Execution:**
- [ ] `libs/web-mcp/` -- new lib (project.json, tsconfig, vitest) with `registerWebMcpTools`, types, and a spec using a fake `navigator.modelContext` -- one tested helper for both apps
- [ ] `tsconfig.base.json` -- add the `@taleart/web-mcp` path
- [ ] `apps/docs/src/app/web-mcp.ts` (+ spec) -- `search_docs`, `list_pages`, `get_page` tools built on search.ts, DOCS_PAGES and the Markdown twins
- [ ] `apps/docs/src/app/app.ts` -- register once in the browser; unregister on destroy
- [ ] `apps/dashboard/src/app/web-mcp.ts` (+ spec) -- `get_session`, `list_projects`, `list_zones`, `get_zone`, `list_tale_groups`, `navigate`, plus `create_zone` and `update_zone` behind a user-confirmation dialog; data and write tools only when signed in
- [ ] `apps/dashboard/src/app/web-mcp-confirm.ts` -- small confirmation dialog (what will change, Allow / Cancel) used by write tools; keyboard and focus handled
- [ ] `apps/dashboard/src/app/app.ts` -- register once in the browser, refresh tool set when sign-in state changes
- [ ] `apps/docs/src/app/pages/mcp.ts` -- one short paragraph: the docs and dashboard also expose WebMCP tools to in-browser agents, with the tool tables; regenerate search index and Markdown twins
- [ ] `README`/docs screenshots are not affected (no visual change)

**Acceptance Criteria:**
- Given a browser with `navigator.modelContext`, when the docs load, then `search_docs`, `list_pages` and `get_page` are registered and return the results in the matrix.
- Given a browser without it, when either app loads, then nothing registers and no error is logged.
- Given the dashboard signed out, when tools are listed, then no data tool is present; after sign-in they appear without a reload.
- Given a write tool call, when the user cancels or does not answer, then nothing is changed.
- Given a viewer role, when an agent calls any dashboard tool, then it sees only what the UI shows that role.

## Implementation Notes

## Plan Change Log

## Review Triage Log

Pass 1 (quick): 0 high, 1 medium, 4 low, 6 false/rejected.
- medium, patch: `navigate` reported success after a guard/redirect sent the user elsewhere. Fixed: compares the final URL, else an error naming where the app went.
- low, patch: backdrop click also fired on the dialog padding. Fixed: only a click outside the dialog box answers no.
- low, defer: allow-list in `web-mcp.ts` is hand-copied from `app.routes.ts` with no test tying them.
- low, defer: no spec for the registration in `app.ts` (tools appear after sign-in; no registration without `modelContext`) or for cross-project reads as a viewer.
- low, defer: `libs/web-mcp` is not an explicit input of the docs build targets.
- false: `get_zone` settings leak secrets. Frame settings are display options shown in the dashboard to the same user; no tokens live there.
- false: `get_page` should use `markdownUrl`. Relative to the base href is deliberate so it works under `nx serve` and on Pages; dev 404 is noted in the report.
- rejected (low, fix adds complexity): `get_session` while the session is loading; re-registration on sign-in change; search snippet segments joined.
- pre-existing, not this change: `.gitignore` and `skills-lock.json` edits.

## Design Notes

WebMCP is a pre-release browser API (early preview in recent Chrome behind a flag), so the helper is the only place that touches it. Tool results use `{ content: [{ type: 'text', text: JSON }] }`.

## Verification

**Commands:**
- `pnpm nx test web-mcp --excludeTaskDependencies` -- expected: passes
- `pnpm nx test docs --excludeTaskDependencies` and `pnpm nx test dashboard --excludeTaskDependencies` -- expected: pass
- `pnpm nx lint docs dashboard web-mcp --excludeTaskDependencies` -- expected: no errors

**Manual checks (if no CLI):**
- In Chrome with WebMCP enabled, the docs and dashboard list their tools (REA `discover_webmcp_tools` or the Chrome inspector) and a tool call returns data.
