import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildAiFiles, MAX_PAGES_WITH_DYNAMIC_TEXT, readGroups, readOrigin, twinFile } from '../../scripts/build-ai-files.mjs';
import { readPages, sectionsOf, templatesOf } from '../../scripts/build-search-index.mjs';
import { toMarkdown, prerenderedArticle } from '../../scripts/docs-markdown.mjs';
import { readSiteFacts } from '../../scripts/site-facts.mjs';
import { DOCS_GROUPS, DOCS_PAGES, SITE_ORIGIN } from './app.routes';

function workspaceRoot(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'nx.json'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('nx.json not found above ' + process.cwd());
    dir = up;
  }
  return dir;
}
const root = workspaceRoot();
const APP = join(root, 'apps/docs/src/app');
const routesSource = readFileSync(join(APP, 'app.routes.ts'), 'utf8');
const readPage = (file: string) => readFileSync(join(APP, 'pages', `${file}.ts`), 'utf8');
const options = { routesSource, readPage, lastmod: () => '2026-01-02', facts: readSiteFacts() };
const result = buildAiFiles(options);
const files = result.files;
const ctx = { origin: SITE_ORIGIN, pageUrl: `${SITE_ORIGIN}/x/`, known: new Map([['x', `${SITE_ORIGIN}/x/`]]) };

describe('Markdown conversion', () => {
  it('converts headings, lists, tables, code, links and images, and drops what the page does not say', () => {
    const { markdown, dynamic } = toMarkdown(
      `<h1>Title</h1><p>Hello <strong>bold</strong> and <code>code</code> <a routerLink="/x" fragment="part">link</a> {{ bound }}.</p>
       <ol><li>One</li><li>Two <ul><li>Nested</li></ul></li></ol>
       <pre><code>a &lt; b</code></pre>
       <table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>x | y</td></tr></tbody></table>
       <img src="images/a.png" alt="Alt text"><script>hidden()</script>
       @if (ok) { <p>Shown {{ '{' }}x{{ '}' }}</p> }`,
      ctx,
    );
    expect(markdown).toContain('# Title');
    expect(markdown).toContain('Hello **bold** and `code` [link](https://taleart.lempert.site/x/#part) .');
    expect(markdown).toContain('1. One\n2. Two\n   - Nested');
    expect(markdown).toContain('```\na < b\n```');
    expect(markdown).toContain('| A | B |\n| --- | --- |\n| 1 | x \\| y |');
    expect(markdown).toContain('![Alt text](https://taleart.lempert.site/images/a.png)');
    expect(markdown).toContain('Shown {x}');
    expect(markdown).not.toContain('hidden()');
    expect(markdown).not.toMatch(/@if|\{\{|^ \}/m);
    expect(dynamic).toEqual(['{{ }} value']);
  });

  it('reads the page component out of a prerendered page', () => {
    const html =
      '<html><head><title>x</title></head><body><docs-root><main><nav>crumbs</nav><div class="article"><router-outlet></router-outlet><docs-a><h1>A</h1><p>Body</p></docs-a></div></main></docs-root></body></html>';
    const article = prerenderedArticle(html)!;
    expect(toMarkdown(article, ctx).markdown).toBe('# A\n\nBody\n');
  });
});

describe('AI files', () => {
  it('writes robots.txt that allows everything and names the sitemap and llms.txt', () => {
    const robots = files.get('robots.txt')!;
    expect(robots).toContain('User-agent: *\nAllow: /');
    expect(robots).not.toMatch(/Disallow:\s*\S/);
    expect(robots).toContain(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`);
    expect(robots).toContain(`${SITE_ORIGIN}/llms.txt`);
  });

  it('lists every docs page in the sitemap, and nothing else', () => {
    const sitemap = files.get('sitemap.xml')!;
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual(DOCS_PAGES.map((p) => (p.path === '' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}/${p.path}/`)));
    expect(sitemap).not.toContain('not-found');
    for (const retired of ['guides-web-sdk', 'guides-android-sdk', 'guides-ios-sdk']) expect(sitemap).not.toContain(retired);
    expect(sitemap).toContain('<lastmod>2026-01-02</lastmod>');
  });

  it('is deterministic: the same sources give the same bytes', () => {
    const again = buildAiFiles(options).files;
    expect([...again.keys()]).toEqual([...files.keys()]);
    for (const [name, text] of files) expect(again.get(name), name).toBe(text);
  });

  it('writes a Markdown twin of every page, led by the same H1', () => {
    for (const page of DOCS_PAGES) {
      const twin = files.get(twinFile(page.path));
      expect(twin, page.path).toBeTruthy();
      const h1 = /^# (.+)$/m.exec(twin!)![1];
      const template = templatesOf(readPage(page.file)).join('\n');
      const html = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(template)?.[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      expect(h1, page.path).toBe(html || page.title);
      expect(twin).toContain(`Source: ${SITE_ORIGIN}`);
    }
  });

  it('keeps every heading of a page in its twin', () => {
    for (const page of DOCS_PAGES) {
      const twin = files.get(twinFile(page.path))!;
      const headings = new Set([...twin.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1]));
      for (const section of sectionsOf(templatesOf(readPage(page.file)).join('\n'))) {
        if (section.anchor) expect(headings.has(section.heading), `${page.path}: ${section.heading}`).toBe(true);
      }
    }
  });

  it('leaves no Angular syntax or unresolved interpolation in a twin', () => {
    for (const page of DOCS_PAGES) {
      const twin = files.get(twinFile(page.path))!;
      expect(twin, page.path).not.toMatch(/\{\{|\}\}|@(?:if|for|else|switch)\b/);
    }
  });

  it('writes llms.txt with a section per group and a link to every twin that exists', () => {
    const llms = files.get('llms.txt')!;
    expect(llms.startsWith('# TaleArt\n\n> ')).toBe(true);
    const groups = [...llms.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(groups).toEqual([...DOCS_GROUPS]);
    const links = [...llms.matchAll(/^- \[([^\]]+)\]\(([^)]+)\): (.+)$/gm)];
    expect(links.length).toBe(DOCS_PAGES.length);
    for (const [, , url, summary] of links) {
      expect(url.startsWith(`${SITE_ORIGIN}/`)).toBe(true);
      expect(files.has(url.slice(SITE_ORIGIN.length + 1)), url).toBe(true);
      expect(summary.trim()).not.toBe('');
    }
  });

  it('writes llms-full.txt with every page inline', () => {
    const full = files.get('llms-full.txt')!;
    for (const page of DOCS_PAGES) expect(full).toContain(`Source: ${SITE_ORIGIN}${page.path === '' ? '' : `/${page.path}`}/`);
  });

  it('says only what the pages and package.json say', () => {
    const facts = readSiteFacts();
    const llms = files.get('llms.txt')!;
    expect(llms).toContain(facts.version);
    expect(llms).toContain(facts.license);
    expect(llms).toContain(facts.npmUrl);
  });

  it('reads the page list, origin and groups from app.routes.ts', () => {
    expect(readOrigin(routesSource)).toBe(SITE_ORIGIN);
    expect(readGroups(routesSource)).toEqual([...DOCS_GROUPS]);
    const pages = readPages(routesSource);
    expect(pages.map((p) => p.path)).toEqual(DOCS_PAGES.map((p) => p.path));
    expect(pages.map((p) => p.description)).toEqual(DOCS_PAGES.map((p) => p.description));
  });

  it('fails on a page without a description, and on an origin with a trailing slash', () => {
    expect(() => buildAiFiles({ ...options, routesSource: routesSource.replace(/\n\s+description: '[^']*',/, '') })).toThrow(/description/);
    expect(() => readOrigin("export const SITE_ORIGIN = 'https://example.org/';")).toThrow();
  });

  it('loses bound text from fewer pages than the build allows', () => {
    expect(result.pagesWithDynamicText.length).toBeLessThanOrEqual(MAX_PAGES_WITH_DYNAMIC_TEXT);
  });

  const built = join(root, 'dist/apps/docs-pages/browser');
  it.skipIf(!existsSync(join(built, 'llms.txt')))('has every file in the built folder, and every llms.txt link resolves', () => {
    for (const name of ['robots.txt', 'sitemap.xml', 'llms.txt', 'llms-full.txt']) expect(existsSync(join(built, name)), name).toBe(true);
    for (const page of DOCS_PAGES) expect(existsSync(join(built, twinFile(page.path))), page.path).toBe(true);
    const llms = readFileSync(join(built, 'llms.txt'), 'utf8');
    for (const m of llms.matchAll(/\]\(([^)]+)\)/g)) {
      expect(existsSync(join(built, m[1].slice(SITE_ORIGIN.length + 1))), m[1]).toBe(true);
    }
  });
  it.skipIf(!existsSync(join(built, 'llms.txt')))('has a resolved, non-trivial Markdown twin for every page, led by its prerendered h1', () => {
    for (const page of DOCS_PAGES) {
      const label = page.path || '(home)';
      const twin = readFileSync(join(built, twinFile(page.path)), 'utf8');
      const html = readFileSync(join(built, page.path, 'index.html'), 'utf8');
      const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
      expect(h1, `${label} h1`).toBeTruthy();
      expect(twin.length, `${label} length`).toBeGreaterThan(200);
      expect(twin, `${label} {{`).not.toContain('{{');
      expect(twin, `${label} @for`).not.toContain('@for');
      expect(twin, `${label} @if`).not.toContain('@if');
      expect(twin, `${label} h1 text`).toContain(h1);
    }
  });
});
