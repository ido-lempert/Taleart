---
title: 'Docs GEO and AEO: make the docs readable, citable and indexable by AI agents and generative search'
type: 'feature'
ticket: ''
created: '2026-12-09'
status: 'built'
baseline_revision: 'ab8c1fcc08d9718880dc568d55ef77983d897e16'
route: 'full'
route_source: 'auto'
risk: 'low'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context: ['{project-root}/_bmad-output/initiative-taleart/docs-shell/spec.md']
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The docs (https://taleart.lempert.site/, prerendered Angular, GitHub Pages) have only a generic site-wide `<meta description>`, one `<title>` per page, and no `robots.txt`, `sitemap.xml`, `llms.txt`, canonical URLs, Open Graph tags or structured data. Crawlers, AI agents and answer engines (ChatGPT, Claude, Perplexity, Gemini, Google AI Overviews) cannot discover every page, cannot tell what TaleArt is, and cannot fetch clean text, so the product is cited rarely or wrongly.

**Approach:** Generate, at build time and from the same page list (`DOCS_PAGES`) and templates the search index already uses, the machine-readable layer: crawl files, per-page metadata and JSON-LD, an `llms.txt` index with Markdown twins of every page, and an answer-first "What is TaleArt" block. Human-visible design stays unchanged.

## Boundaries & Constraints

**Always:**
- One source of truth: page list, titles, groups from `DOCS_PAGES`; text from the page templates (as `build-search-index.mjs` does). Nothing hand-maintained per page except a one-sentence `description` field added to each `DOCS_PAGES` entry.
- Canonical origin `https://taleart.lempert.site` is a single constant; no trailing-slash or `www` variants.
- Every fact in metadata, JSON-LD and Markdown twins comes from the page text or `package.json` (name, version, license); never invented claims, ratings, prices or FAQ the page does not show.
- Output must be valid and deterministic (same input, same bytes); every new file is checked by a unit spec that fails the build.
- No third-party requests, scripts or trackers; existing a11y, bundle budget (initial under 500 KB) and prerender of every route stay green.

**Never:**
- No cloaking: Markdown twins and JSON-LD say what the HTML page says. No hidden text, no keyword stuffing.
- No `FAQPage` markup (no real Q&A sections exist); no `noindex` on real pages; no blocking of AI crawlers.
- No change to page design, navigation, copy meaning or routes; legal pages keep their text.
- Not in scope: dashboard or API hosts, SSR hosting changes, analytics on AI referrals, paid tools, off-site work (listings, backlinks).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Crawl files | Pages build | `robots.txt` allows all, names sitemap and `llms.txt`; `sitemap.xml` lists every `DOCS_PAGES` URL with `lastmod` from git, not `not-found` | Build fails on a route missing from the sitemap |
| Page head | Any real page | Prerendered `<head>` has unique title, description, canonical, `og:*`, `twitter:card`, JSON-LD `TechArticle` + `BreadcrumbList` | Spec fails on empty or duplicate title/description |
| Home page | `/` | Adds `SoftwareApplication` and `WebSite` JSON-LD (name, description, license, repo, SDK package links) | Missing `package.json` field fails generation |
| Agent fetch | `/llms.txt`, `/llms-full.txt`, `/<path>.md` | Index with one-line summaries, all pages concatenated, and one clean Markdown file per page | Page with unresolved interpolation emits a warning list, fails over a threshold |
| Not found / aliases | `not-found`, old SDK-guide redirects | `noindex` on not-found; redirect aliases excluded from sitemap | None |
| Answer-first | Getting started | A visible, 2 to 3 sentence "What TaleArt is, who it is for, what it is not" definition at the top, same text reused as the `description` | None |

</frozen-after-approval>

## Code Map

- `apps/docs/src/app/app.routes.ts` -- `DOCS_PAGES` (path, label, title, group, file); title built as `${title} · TaleArt docs` at line ~414; add `description`
- `apps/docs/src/app/app.ts` -- shell; hook for a `Title`/`Meta`/`DOCUMENT` head service that sets canonical, OG and JSON-LD per route (runs during prerender)
- `apps/docs/src/index.html` -- static head: generic description, no canonical or OG; keep as fallback
- `apps/docs/scripts/build-search-index.mjs` -- reuse its template-to-text extraction for Markdown twins; factor shared helper, keep `MAX_BYTES` spec green
- `apps/docs/scripts/finish-pages.mjs` -- Pages post-build; add robots, sitemap, llms files and `.md` twins here (or a sibling `build-ai-files.mjs`)
- `apps/docs/project.json` -- `build-pages`, `build` assets, test `inputs`; wire the new script and cache inputs
- `apps/docs/public/` -- static home for `robots.txt` if kept hand-written
- `apps/docs/src/app/pages/getting-started.ts`, `concepts.ts` -- home for the answer-first definition block
- `apps/docs/src/app/pages-build.spec.ts`, `search-index.spec.ts` -- pattern for build-output specs
- `.github/workflows/docs-pages.yml` -- unchanged unless the script needs a git depth for `lastmod` (`fetch-depth: 0`)
- Do not change: page templates' visible copy, `libs/web-sdk`, API or dashboard.

## Tasks & Acceptance

**Execution:**
- [ ] `apps/docs/src/app/app.routes.ts` -- add one-sentence `description` per page; export `SITE_ORIGIN` -- single source for metadata
- [ ] `apps/docs/src/app/page-head.ts` (new) + `app.ts` -- on each navigation set title, description, canonical, OG, Twitter and JSON-LD (TechArticle, BreadcrumbList; SoftwareApplication on home); `noindex` for not-found -- prerendered HTML carries it
- [ ] `apps/docs/scripts/build-ai-files.mjs` (new) -- generate `robots.txt`, `sitemap.xml`, `llms.txt`, `llms-full.txt`, per-page `.md` into the Pages output; share extraction with the search index script
- [ ] `apps/docs/project.json` -- run it in `build-pages` (and `build`), declare inputs
- [ ] `apps/docs/src/app/pages/getting-started.ts` -- add the visible answer-first definition; keep headings as questions where natural ("How do I add a zone to my site?")
- [ ] `apps/docs/src/app/page-head.spec.ts`, `apps/docs/src/app/ai-files.spec.ts` -- unit specs from the matrix: unique titles/descriptions, sitemap covers every route, llms.txt links resolve to existing files, twins match page headings, JSON-LD parses
- [ ] `apps/docs/README.md` -- document the layer and how to add a page

**Acceptance Criteria:**
- Given the Pages build, when `dist/apps/docs-pages/browser` is listed, then `robots.txt`, `sitemap.xml`, `llms.txt`, `llms-full.txt` and a `.md` for every docs page exist.
- Given any built page's HTML, when its head is parsed, then title and description are unique across pages, a canonical equals the page's absolute URL, and every JSON-LD block is valid JSON with `@context` schema.org.
- Given `llms.txt`, when each link is followed in the built folder, then it resolves to an existing file.
- Given the changes, when `pnpm nx run-many -t test,lint,build -p docs` runs, then all pass with budgets unchanged and docs-e2e a11y green.
- Given the live site after deploy, when the Rich Results Test and a sitemap validator run on `/`, `/concepts` and a guide, then they report no errors (manual).

## Implementation Notes

## Plan Change Log

## Review Triage Log

Quick lens, one pass. No patch, bad_plan or intent_gap entries; all findings deferred or rejected.

| Finding | Verdict | Route | Evidence |
|---|---|---|---|
| Production `build` has no AI files | low | defer | Deploy is `build-pages`, which runs the script; `build-ai-files` target exists for dist/apps/docs. |
| Specs test fallback twins, not prerendered | medium | defer | Real: built-output spec checks only file existence. |
| Threshold 30 too loose | low | defer | Threshold only applies to the template fallback; main() prefers prerendered HTML. |
| `stripAngular` renders both @if branches | low | defer | Only affects the fallback path. |
| `prerenderedArticle` assumes DOM shape | maybe-false | defer | Falls back to template when null; needs a built-HTML content check. |
| SoftwareApplication lacks offers/rating | maybe-false | defer | Google may flag it as a warning or error; plan forbids inventing prices. Settle with the Rich Results Test after deploy. |
| og:type article on home, no og:image | low | defer | Not required by the plan. |
| noindex on a URL with matrix params | maybe-false | defer | No route produces such a URL. |
| lastmod only from page file | low | defer | Cosmetic. |
| Generated site-facts drift on version bump | low | defer | Spec fails loudly; regenerate with generate-docs-data. |
| Description regex fragility | low | defer | README documents the apostrophe restriction. |
| `.definition` unstyled, headings not question-style | low | defer | Plain paragraph renders fine; question headings were optional ("where natural"). |
| index.html description not synced | low | defer | Static fallback only. |

## Design Notes

- `llms.txt` follows the llmstxt.org shape: H1 name, blockquote summary, then H2 sections per `DOCS_GROUPS` with `- [Title](url.md): description`. `llms-full.txt` is the same pages inline, so an agent loads the whole docs in one fetch. Twins live next to the HTML (`/concepts.md`), so a crawler reading the HTML can find them via `<link rel="alternate" type="text/markdown">`.
- No standard guarantees any engine reads `llms.txt` today; it is cheap and harmless. The measurable wins are crawlability (sitemap, canonical), clean extractable text (prerender, answer-first lead, question-style headings) and accurate entity data (JSON-LD).

## Verification

**Commands:**
- `pnpm nx run docs:build-pages` -- expected: success, new files in `dist/apps/docs-pages/browser`
- `pnpm nx test docs` -- expected: all specs pass
- `pnpm nx run-many -t lint,build -p docs` -- expected: success within budgets

**Manual checks (if no CLI):**
- `curl -s https://taleart.lempert.site/llms.txt` and a page `.md` after deploy; Rich Results Test on `/`; ask two AI assistants "what is TaleArt and how do I install its web SDK" and compare to before.
