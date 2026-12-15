// Writes the docs' machine-readable layer into a built site folder (`nx run docs:build-pages` runs it after the
// Pages build): robots.txt, sitemap.xml, llms.txt (an index with one line per page), llms-full.txt (every page in
// one file) and one Markdown twin per page (`/concepts.md`, `/index.md` for the home page).
//
// One source of truth: the page list, titles, groups and descriptions come from DOCS_PAGES in app.routes.ts, the
// text from the page templates (as build-search-index.mjs reads them), the facts from the Web SDK's package.json.
// The output is deterministic: the same sources give the same bytes (the sitemap's `lastmod` is the date of the
// page file's last git commit, so a shallow clone gives every page the clone's date: the Pages workflow fetches
// full history).
//
// Usage: node apps/docs/scripts/build-ai-files.mjs [site folder]  (default dist/apps/docs-pages/browser)
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prerenderedArticle, toMarkdown } from './docs-markdown.mjs';
import { readPages, templatesOf } from './build-search-index.mjs';
import { readSiteFacts, ROOT } from './site-facts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const APP = resolve(here, '../src/app');
/** Pages whose text a build may not lose to unresolved bindings: the build fails when more pages than this report some. */
export const MAX_PAGES_WITH_DYNAMIC_TEXT = 30;

/** The canonical origin, from SITE_ORIGIN in app.routes.ts. */
export function readOrigin(routesSource) {
  const origin = /export const SITE_ORIGIN\s*=\s*'([^']+)'/.exec(routesSource)?.[1];
  if (!origin || origin.endsWith('/') || !/^https:\/\/[^/]+$/.test(origin)) {
    throw new Error('SITE_ORIGIN in app.routes.ts must be one https origin without a trailing slash');
  }
  return origin;
}

/** The home page's group order, from DOCS_GROUPS. */
export function readGroups(routesSource) {
  const block = /export const DOCS_GROUPS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(routesSource)?.[1];
  if (!block) throw new Error('DOCS_GROUPS not found in app.routes.ts');
  return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

const pageUrl = (origin, path) => (path === '' ? `${origin}/` : `${origin}/${path}/`);
/** Where a page's Markdown twin lives, relative to the site folder. */
export const twinFile = (path) => `${path === '' ? 'index' : path}.md`;
const escapeXml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Builds every file. `readPage(file)` returns a page's source, `readBuiltPage(path)` its prerendered HTML or null,
 * `lastmod(file)` a date (YYYY-MM-DD) or ''.
 * Returns { files: Map(relative path -> text), warnings: string[], pagesWithDynamicText: string[] }.
 */
export function buildAiFiles({ routesSource, readPage, readBuiltPage = () => null, lastmod, facts }) {
  const origin = readOrigin(routesSource);
  const pages = readPages(routesSource);
  const groups = readGroups(routesSource);
  const known = new Map(pages.map((p) => [p.path, pageUrl(origin, p.path)]));
  const files = new Map();
  const dynamicPages = [];
  const warnings = [];

  const home = pages.find((p) => p.path === '');
  if (!home?.description) throw new Error('The home page needs a description in DOCS_PAGES');
  for (const page of pages) {
    if (!page.description?.trim()) throw new Error(`DOCS_PAGES: "${page.path}" has no description`);
  }

  const bodies = [];
  for (const page of pages) {
    const url = known.get(page.path);
    const ctx = { origin, pageUrl: url, known };
    // The prerendered page is the truth (bound values and loops resolved); without a build, the template is read.
    const built = readBuiltPage(page.path);
    const article = built ? prerenderedArticle(built) : null;
    const { markdown, dynamic } = article
      ? toMarkdown(article, ctx)
      : toMarkdown(templatesOf(readPage(page.file)).join('\n'), ctx);
    if (dynamic.length > 0) {
      // Only the template fallback counts toward the threshold; a prerendered page has its bound text resolved.
      if (!article) dynamicPages.push(page.path || '(home)');
      warnings.push(`${page.path || '(home)'}: ${dynamic.join(', ')} left out of the Markdown twin`);
    }
    // The twin leads with the page's own H1 (every page template has one), then its source address.
    const [first, ...rest] = markdown.split('\n');
    const h1 = first.startsWith('# ') ? first : `# ${page.title}`;
    const body = first.startsWith('# ') ? rest.join('\n') : markdown;
    const twin = `${h1}\n\nSource: ${url}\n${body.startsWith('\n') ? '' : '\n'}${body}`.replace(/\n{3,}/g, '\n\n');
    files.set(twinFile(page.path), twin.endsWith('\n') ? twin : `${twin}\n`);
    bodies.push({ page, url, twin: files.get(twinFile(page.path)) });
  }

  files.set(
    'robots.txt',
    [
      'User-agent: *',
      'Allow: /',
      '',
      `Sitemap: ${origin}/sitemap.xml`,
      `# Markdown index of these docs for AI agents: ${origin}/llms.txt`,
      `# OpenAPI description of the TaleArt API: ${origin}/openapi.json`,
      '',
    ].join('\n'),
  );

  // Agentic Resource Discovery (agenticresourcediscovery.org, v0.91): what an agent can find on this domain.
  const host = new URL(origin).host;
  files.set(
    '.well-known/ard.json',
    `${JSON.stringify(
      {
        entries: [
          {
            '@context': 'https://agenticresourcediscovery.org/context/v1',
            identifier: `urn:air:${host}:api:taleart`,
            displayName: 'TaleArt Management and Delivery API',
            type: 'application/openapi+json',
            url: `${origin}/openapi.json`,
            description: 'OpenAPI description of the TaleArt API. The API is self-hosted: the server URL is the /api/v1 path on your own install.',
            representativeQueries: ['How do I create a zone through the TaleArt API?', 'Which TaleArt API operations list the tales of a zone?'],
          },
          {
            '@context': 'https://agenticresourcediscovery.org/context/v1',
            identifier: `urn:air:${host}:docs:taleart`,
            displayName: 'TaleArt docs (Markdown index)',
            type: 'text/markdown',
            url: `${origin}/llms.txt`,
            description: 'Index of the TaleArt docs with one Markdown twin per page, and when to use TaleArt.',
            representativeQueries: ['What does TaleArt do and who is it for?', 'How do I install a TaleArt zone on a web page?'],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  // RFC 9727 API catalog: points agents at the OpenAPI description and the human docs of the TaleArt API.
  files.set(
    '.well-known/api-catalog',
    `${JSON.stringify(
      {
        linkset: [
          {
            anchor: `${origin}/api-reference/`,
            'service-desc': [{ href: `${origin}/openapi.json`, type: 'application/json' }],
            'service-doc': [{ href: `${origin}/api-reference/`, type: 'text/html' }],
            describedby: [{ href: `${origin}/llms.txt`, type: 'text/plain' }],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  const entries = pages.map((page) => {
    const date = lastmod(page.file);
    return `  <url>\n    <loc>${escapeXml(known.get(page.path))}</loc>${date ? `\n    <lastmod>${date}</lastmod>` : ''}\n  </url>`;
  });
  files.set(
    'sitemap.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>\n`,
  );
  for (const page of pages) {
    if (!files.get('sitemap.xml').includes(`<loc>${escapeXml(known.get(page.path))}</loc>`)) {
      throw new Error(`sitemap.xml is missing ${known.get(page.path)}`);
    }
  }

  const lines = [
    '# TaleArt',
    '',
    `> ${home.description}`,
    '',
    `The docs for TaleArt ${facts.version}, licensed ${facts.license}. Source: ${facts.repositoryUrl}. Web SDK on npm: ${facts.npmUrl} (${facts.packageName}). Every page below has a Markdown twin; ${origin}/llms-full.txt has all of them in one file.`,
  ];
  for (const group of groups) {
    const inGroup = pages.filter((p) => p.group === group);
    if (inGroup.length === 0) continue;
    lines.push('', `## ${group}`, '');
    for (const page of inGroup) lines.push(`- [${page.title}](${origin}/${twinFile(page.path)}): ${page.description}`);
  }
  lines.push(
    '',
    'When to use TaleArt: pick it when a team that already runs a website or an Android/iOS app wants to show stories, promotions and polls in zones, managed from a dashboard, and to host it themselves. Do not pick it to build a website, to host a site, or as a hosted SaaS: there is no shared hosted TaleArt to sign up for.',
    `For agents using the API: the OpenAPI 3 description is ${origin}/openapi.json and the RFC 9727 API catalog is ${origin}/.well-known/api-catalog. The API is self-hosted: the server URL is the /api/v1 path on your own install, and its MCP server is /api/v1/mcp/sse (see ${origin}/mcp.md).`,
  );
  files.set('llms.txt', `${lines.join('\n')}\n`);

  const full = [`# TaleArt docs`, '', `> ${home.description}`];
  for (const { twin } of bodies) full.push('', '---', '', twin.trimEnd());
  files.set('llms-full.txt', `${full.join('\n')}\n`);

  return { files, warnings, pagesWithDynamicText: dynamicPages };
}

/** The date of the last commit that touched a page's source, as YYYY-MM-DD; '' when git cannot say. */
function gitLastmod(file) {
  try {
    return execFileSync('git', ['log', '-1', '--format=%cs', '--', `apps/docs/src/app/pages/${file}.ts`], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function main() {
  const outDir = resolve(process.argv[2] ?? 'dist/apps/docs-pages/browser');
  const routesSource = readFileSync(resolve(APP, 'app.routes.ts'), 'utf8');
  const { files, warnings, pagesWithDynamicText } = buildAiFiles({
    routesSource,
    readPage: (file) => readFileSync(resolve(APP, 'pages', `${file}.ts`), 'utf8'),
    readBuiltPage: (path) => {
      try {
        return readFileSync(join(outDir, path, 'index.html'), 'utf8');
      } catch {
        return null;
      }
    },
    lastmod: gitLastmod,
    facts: readSiteFacts(),
  });
  if (warnings.length > 0) {
    console.warn(`Markdown twins: ${warnings.length} page(s) with text the build cannot resolve:`);
    for (const warning of warnings) console.warn(`  - ${warning}`);
  }
  if (pagesWithDynamicText.length > MAX_PAGES_WITH_DYNAMIC_TEXT) {
    console.error(`More than ${MAX_PAGES_WITH_DYNAMIC_TEXT} pages lose bound text in their Markdown twin.`);
    process.exit(1);
  }
  try {
    const spec = readFileSync(resolve(ROOT, 'libs/contract/src/generated/openapi.json'), 'utf8');
    files.set('openapi.json', spec);
    files.set('swagger.json', spec);
  } catch {
    console.warn('openapi.json not generated yet: root openapi.json skipped');
  }
  for (const [name, text] of files) {
    const target = join(outDir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  console.log(`AI files: ${files.size} written to ${outDir} (robots.txt, sitemap.xml, llms.txt, llms-full.txt, ${files.size - 4} .md)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
