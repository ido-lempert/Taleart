import { toolError, toolResult, type WebMcpTool } from '@taleart/web-mcp';
import { DOCS_PAGES } from './app.routes';
import { pageUrl } from './page-head';
import { prepareIndex, queryTerms, search, snippet, type PreparedIndex, type SearchIndex } from './search';

/** The most hits `search_docs` returns. */
export const MAX_TOOL_HITS = 10;

/** The pages an agent can read, from the docs' own list. */
const pagePaths = (): string[] => DOCS_PAGES.map((page) => page.path);

/** A page's address as the tools state it: `concepts`, or `` for the home page; slashes around it are tolerated. */
function normalisePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const path = value.trim().replace(/^\/+|\/+$/g, '');
  return path === 'index' ? '' : path;
}

/**
 * The docs' read-only WebMCP tools: search, the list of pages, and a page as Markdown. They read the same files the
 * site serves (search-index.json and the Markdown twins), relative to the document's base address.
 */
export function docsWebMcpTools(baseUri: string, fetcher: typeof fetch = (...args) => fetch(...args)): WebMcpTool[] {
  let loading: Promise<PreparedIndex> | null = null;
  const index = (): Promise<PreparedIndex> => {
    loading ??= fetcher(new URL('search-index.json', baseUri))
      .then((response) => {
        if (!response.ok) throw new Error(`search-index.json: ${response.status}`);
        return response.json() as Promise<SearchIndex>;
      })
      .then(prepareIndex)
      .catch((err: unknown) => {
        loading = null;
        throw err;
      });
    return loading;
  };

  return [
    {
      name: 'search_docs',
      description: 'Searches the TaleArt docs. Returns up to 10 matching sections, best first.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Words to look for, such as "zone key".' } },
        required: ['query'],
      },
      annotations: { readOnlyHint: true },
      async execute(input) {
        const query = typeof input['query'] === 'string' ? input['query'] : '';
        if (query.trim() === '') return toolError('Give a query to search for.');
        let prepared: PreparedIndex;
        try {
          prepared = await index();
        } catch {
          return toolError('search index unavailable');
        }
        const terms = queryTerms(query);
        return toolResult(
          search(prepared, query, MAX_TOOL_HITS).map(({ page, section }) => ({
            page: page.t,
            path: page.p,
            section: section.h,
            anchor: section.a,
            snippet: snippet(section.x, terms)
              .map((part) => part.text)
              .join(''),
            url: pageUrl(page.p) + (section.a ? `#${section.a}` : ''),
          })),
        );
      },
    },
    {
      name: 'list_pages',
      description: 'Lists every page of the TaleArt docs: path, title, group and a one-sentence description.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: () =>
        toolResult(
          DOCS_PAGES.map((page) => ({
            path: page.path,
            title: page.title,
            group: page.group,
            description: page.description,
            url: pageUrl(page.path),
          })),
        ),
    },
    {
      name: 'get_page',
      description: 'Returns one docs page as Markdown. Take the path from list_pages ("" is the home page).',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'The page path, such as "concepts".' } },
        required: ['path'],
      },
      annotations: { readOnlyHint: true },
      async execute(input) {
        const path = normalisePath(input['path']);
        if (path === null || !pagePaths().includes(path)) {
          return toolError(`Unknown path. Valid paths: ${pagePaths().map((p) => `"${p}"`).join(', ')}`);
        }
        let response: Response;
        try {
          response = await fetcher(new URL(`${path === '' ? 'index' : path}.md`, baseUri));
        } catch {
          return toolError('The page could not be loaded.');
        }
        if (!response.ok) return toolError(`The page could not be loaded (${response.status}).`);
        return toolResult({ path, url: pageUrl(path), markdown: await response.text() });
      },
    },
  ];
}
