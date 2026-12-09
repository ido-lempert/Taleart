# TaleArt docs

The public docs site: `nx run docs:build` writes static, prerendered pages to `dist/apps/docs/browser`,
which any static host serves. `nx run docs-e2e:e2e` and `nx run docs-e2e:a11y` test the built site.

## Hosting

Serve the site with a Content Security Policy. The API reference page runs Swagger UI and lets a reader
paste an API token into it, so a policy that only lets the site's own scripts run, and only lets the
page call the APIs you expect, keeps an injected script from reading or sending that token. A starting
point, as a response header on every page:

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'sha256-…'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://api.example.com http://localhost:3333; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

- `script-src`: the site's own files (the app, and Swagger UI under `/swagger-ui/`, which the page
  also loads with Subresource Integrity) plus the hashes of the small inline scripts Angular writes
  into each prerendered page (its event replay and state). Take the hashes from the built HTML, or turn
  on Angular's automatic CSP (`security.autoCsp` in the build options), which adds them for you.
- `style-src 'unsafe-inline'`: Angular's prerendered component styles and Swagger UI's inline styles.
- `img-src data:`: Swagger UI's icons are data URLs.
- `connect-src`: the API URLs readers may set on the API reference page. Try it out calls only what
  this allows, so list your TaleArt API origins (and `http://localhost:3333` if readers try a local
  API); requests to any other API URL are blocked by the browser.
- Send `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` too.

## Machine-readable layer (search engines, AI agents, answer engines)

The docs are prerendered, so every page is plain HTML. On top of that the build writes the files a crawler or an
AI agent looks for. Nothing here is hand-maintained per page except one sentence, the `description` of a page.

| What | Where it comes from | Output |
| --- | --- | --- |
| Title, description, canonical, Open Graph, Twitter card, JSON-LD (`TechArticle`, `BreadcrumbList`; `WebSite` and `SoftwareApplication` on the home page) | `DOCS_PAGES` in `src/app/app.routes.ts`, `SITE_ORIGIN`, `libs/web-sdk/package.json` (through `src/app/site-facts.generated.ts`); set by `src/app/page-head.ts` on each navigation, so the prerendered `<head>` carries them | in every page's HTML |
| `noindex` | the not-found page only (`404.html`) | `<meta name="robots">` |
| `robots.txt` (allows everything, names the sitemap and `llms.txt`), `sitemap.xml` (every page, `lastmod` from git), `llms.txt` (index, one line per page), `llms-full.txt` (all pages in one file), one Markdown twin per page (`/concepts.md`, `/index.md` for the home page) | `scripts/build-ai-files.mjs`, from `DOCS_PAGES`, the prerendered pages (the templates when a page is not built) and `package.json` | site root |

- `nx run docs:build-pages` (GitHub Pages) runs the script after the build; `nx run docs:build-ai-files` does the same for the production build in `dist/apps/docs/browser`. The Pages workflow checks out the full git history, so `lastmod` is each page's own date.
- A page address is its route with a trailing slash (`https://taleart.lempert.site/concepts/`), the form GitHub Pages serves; the one origin is `SITE_ORIGIN`.
- The Markdown twin says what the HTML page says: no hidden text, no added claims. When a page is not prerendered, the script reads its template and lists, as a warning, the bound values (`{{ }}`) and loops it cannot resolve; it fails when more pages than `MAX_PAGES_WITH_DYNAMIC_TEXT` lose text.
- `nx run docs:generate-docs-data` rewrites `site-facts.generated.ts` and fails on a missing `package.json` field (name, version, license, description, repository, homepage, bugs).
- Not used: `FAQPage` markup (the docs have no Q&A sections), analytics, third-party requests.

To add a page: add its entry to `DOCS_PAGES` with a one-sentence `description` (unique, no apostrophes in the single-quoted string), and give its template an `<h1>`. The sitemap, `llms.txt`, the Markdown twin and the head follow; `src/app/page-head.spec.ts` and `src/app/ai-files.spec.ts` fail the build when a title or description repeats, a page is missing from the sitemap or `llms.txt`, or a link does not resolve.
