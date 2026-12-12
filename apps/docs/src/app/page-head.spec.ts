import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sectionsOf, templatesOf } from '../../scripts/build-search-index.mjs';
import { readSiteFacts } from '../../scripts/site-facts.mjs';
import { DOCS_PAGES, SITE_ORIGIN } from './app.routes';
import { headFor, jsonLdText, markdownUrl, pageUrl } from './page-head';
import { SITE_FACTS } from './site-facts.generated';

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

describe('page head', () => {
  it('has a unique, non-empty title and description on every page', () => {
    const heads = DOCS_PAGES.map((page) => headFor(page.path));
    for (const head of heads) {
      expect(head.title.trim()).not.toBe('');
      expect(head.description.trim()).not.toBe('');
    }
    expect(new Set(heads.map((h) => h.title)).size).toBe(heads.length);
    expect(new Set(heads.map((h) => h.description)).size).toBe(heads.length);
  });

  it('keeps every description to one sentence-sized line, without markup', () => {
    for (const page of DOCS_PAGES) {
      expect(page.description, page.path).not.toMatch(/[<>]/);
      expect(page.description.length, page.path).toBeLessThanOrEqual(420);
    }
  });

  it('gives each page one absolute canonical on the single origin, and a Markdown twin', () => {
    expect(SITE_ORIGIN).toBe('https://taleart.lempert.site');
    const seen = new Set<string>();
    for (const page of DOCS_PAGES) {
      const head = headFor(page.path);
      expect(head.canonical).toBe(pageUrl(page.path));
      expect(head.canonical!.startsWith(`${SITE_ORIGIN}/`)).toBe(true);
      expect(head.canonical).not.toContain('www.');
      expect(head.markdown).toBe(markdownUrl(page.path));
      expect(head.noindex).toBe(false);
      expect(seen.has(head.canonical!)).toBe(false);
      seen.add(head.canonical!);
    }
    expect(pageUrl('')).toBe(`${SITE_ORIGIN}/`);
    expect(markdownUrl('')).toBe(`${SITE_ORIGIN}/index.md`);
  });

  it('marks the not-found page noindex, without a canonical or structured data', () => {
    for (const head of [headFor(null), headFor('no-such-page')]) {
      expect(head.noindex).toBe(true);
      expect(head.canonical).toBeNull();
      expect(head.jsonLd).toEqual([]);
    }
  });

  it('writes valid schema.org JSON-LD: a TechArticle and a BreadcrumbList per page, more on the home page', () => {
    for (const page of DOCS_PAGES) {
      const blocks = headFor(page.path).jsonLd.map((block) => JSON.parse(jsonLdText(block)));
      for (const block of blocks) expect(block['@context']).toBe('https://schema.org');
      const types = blocks.map((b) => b['@type']);
      expect(types).toContain('TechArticle');
      expect(types).toContain('BreadcrumbList');
      expect(types.includes('SoftwareApplication'), page.path).toBe(page.path === '');
      expect(types.includes('WebSite'), page.path).toBe(page.path === '');
      const article = blocks.find((b) => b['@type'] === 'TechArticle');
      expect(article.url).toBe(pageUrl(page.path));
      expect(article.description).toBe(page.description);
    }
  });

  it('describes the software on the home page only with facts from package.json', () => {
    const app = headFor('').jsonLd.find((b) => b['@type'] === 'SoftwareApplication')!;
    expect(app['softwareVersion']).toBe(SITE_FACTS.version);
    expect(app['sameAs']).toEqual([SITE_FACTS.repositoryUrl, SITE_FACTS.npmUrl]);
    expect(String(app['license'])).toContain('apache.org');
    expect(app).not.toHaveProperty('offers');
    expect(app).not.toHaveProperty('aggregateRating');
    expect(Object.keys(headFor('').jsonLd.find((b) => b['@type'] === 'TechArticle')!)).not.toContain('author');
  });

  it('keeps the generated site facts in step with the Web SDK package.json', () => {
    expect(SITE_FACTS).toEqual(readSiteFacts());
  });

  it('cannot let JSON-LD text end its script element', () => {
    expect(jsonLdText({ a: '</script><b>' })).not.toContain('<');
  });

  it('reuses the visible answer-first definition on the home page as its description', () => {
    const source = readFileSync(join(root, 'apps/docs/src/app/pages/getting-started.ts'), 'utf8');
    const template = templatesOf(source).join('\n');
    const visible = /<p class="definition">([\s\S]*?)<\/p>/.exec(template)?.[1].replace(/\s+/g, ' ').trim();
    expect(visible).toBeTruthy();
    expect(DOCS_PAGES.find((p) => p.path === '')!.description).toBe(visible);
    // It sits at the top: the first section after the hero's intro.
    const sections = sectionsOf(template);
    expect(sections[1].heading).toBe('What is TaleArt?');
    expect(visible!.split(/(?<=\.)\s/).length).toBeLessThanOrEqual(3);
  });

  const built = join(root, 'dist/apps/docs-pages/browser');
  it.skipIf(!existsSync(join(built, 'concepts/index.html')))('is in the prerendered HTML of every page when built', () => {
    const titles = new Set<string>();
    const descriptions = new Set<string>();
    for (const page of DOCS_PAGES) {
      const html = readFileSync(join(built, page.path, 'index.html'), 'utf8');
      const head = html.slice(0, html.indexOf('</head>'));
      const title = /<title>([^<]*)<\/title>/.exec(head)![1];
      const description = /<meta name="description" content="([^"]*)"/.exec(head)![1];
      expect(title).not.toBe('');
      expect(titles.has(title), `duplicate title ${title}`).toBe(false);
      expect(descriptions.has(description), `duplicate description on ${page.path}`).toBe(false);
      titles.add(title);
      descriptions.add(description);
      expect(head).toContain(`<link rel="canonical" href="${pageUrl(page.path)}">`);
      expect(head).toContain(`<meta property="og:url" content="${pageUrl(page.path)}">`);
      expect(head).toContain('<meta name="twitter:card" content="summary_large_image">');
      expect(head).toContain('<meta property="og:image" content="https://taleart.lempert.site/images/og-image.png">');
      expect(head).toContain('<meta name="twitter:image" content="https://taleart.lempert.site/images/og-image.png">');
      const blocks = [...head.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
      expect(blocks.length).toBeGreaterThanOrEqual(2);
      for (const block of blocks) expect(JSON.parse(block[1])['@context']).toBe('https://schema.org');
      expect(head).not.toContain('noindex');
    }
    const notFound = readFileSync(join(built, 'not-found/index.html'), 'utf8');
    expect(notFound).toContain('<meta name="robots" content="noindex">');
    expect(notFound).not.toContain('rel="canonical"');
  });
});
