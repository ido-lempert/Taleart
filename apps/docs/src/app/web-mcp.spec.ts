import { DOCS_PAGES } from './app.routes';
import { docsWebMcpTools } from './web-mcp';
import type { SearchIndex } from './search';

const index: SearchIndex = {
  v: 1,
  pages: [{ p: 'concepts', t: 'Concepts', g: 'Introduction' }],
  s: [{ i: 0, a: 'zones', h: 'Zones', x: 'A zone key names a zone in your site.' }],
};
const agent = { requestUserInteraction: <T>(step: () => T | Promise<T>) => Promise.resolve(step()) };
const base = 'https://docs.example/';

function fetcher(handler: (url: string) => Response | Promise<Response>): typeof fetch {
  return ((url: URL | string) => Promise.resolve(handler(String(url)))) as typeof fetch;
}
const json = (value: unknown) => new Response(JSON.stringify(value));

function tool(name: string, f: typeof fetch) {
  const found = docsWebMcpTools(base, f).find((t) => t.name === name);
  if (!found) throw new Error(name);
  return found;
}
const text = (result: Awaited<ReturnType<ReturnType<typeof tool>['execute']>>) => result.content[0].text;

describe('docs WebMCP tools', () => {
  it('offers the three read-only tools', () => {
    const tools = docsWebMcpTools(base, fetcher(() => json(index)));
    expect(tools.map((t) => t.name)).toEqual(['search_docs', 'list_pages', 'get_page']);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
  });

  it('searches the index and reads it once', async () => {
    const f = vi.fn(fetcher(() => json(index)));
    const search = tool('search_docs', f);
    const result = await search.execute({ query: 'zone key' }, agent);
    const hits = JSON.parse(text(result));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ page: 'Concepts', path: 'concepts', section: 'Zones', anchor: 'zones' });
    expect(hits[0].url).toBe('https://taleart.lempert.site/concepts/#zones');
    expect(hits[0].snippet).toContain('zone key');
    await search.execute({ query: 'zone' }, agent);
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0][0])).toBe('https://docs.example/search-index.json');
  });

  it('says so when the index cannot be read', async () => {
    const result = await tool('search_docs', fetcher(() => new Response('', { status: 500 }))).execute({ query: 'zone' }, agent);
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('search index unavailable');
  });

  it('lists every page', async () => {
    const result = await tool('list_pages', fetcher(() => json(index))).execute({}, agent);
    expect(JSON.parse(text(result)).map((p: { path: string }) => p.path)).toEqual(DOCS_PAGES.map((p) => p.path));
  });

  it("returns a page's Markdown twin", async () => {
    const urls: string[] = [];
    const f = fetcher((url) => {
      urls.push(url);
      return new Response('# Concepts');
    });
    const result = await tool('get_page', f).execute({ path: '/concepts/' }, agent);
    expect(JSON.parse(text(result)).markdown).toBe('# Concepts');
    expect((await tool('get_page', f).execute({ path: '' }, agent)).isError).toBeUndefined();
    expect(urls).toEqual(['https://docs.example/concepts.md', 'https://docs.example/index.md']);
  });

  it('lists the valid paths for an unknown page', async () => {
    const result = await tool('get_page', fetcher(() => json(index))).execute({ path: 'nope' }, agent);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('"concepts"');
  });
});
