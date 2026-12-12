import { signal } from '@angular/core';
import type { WebMcpTool } from '@taleart/web-mcp';
import { dashboardWebMcpTools, type DashboardToolDeps } from './web-mcp';

const P1 = 'p1';
const zone = { id: 'z1', name: 'Home', slug: 'home', projectId: P1, frame: { type: 'bar', settings: {} }, visibility: { visible: true } };
const agent = { requestUserInteraction: <T>(step: () => T | Promise<T>) => Promise.resolve(step()) };

function setup(role: 'viewer' | 'publisher' = 'publisher', answer = true) {
  const user = signal<{ name: string; email: string; role: string } | null>({ name: 'Ada', email: 'a@x.io', role: 'admin' });
  const zones = signal([zone]);
  const projects = [{ id: P1, name: 'Shop', role }];
  const store = {
    projects: () => projects,
    zones,
    selectedProjectId: () => P1,
    selectedProject: () => projects[0],
    zone: (id: string) => zones().find((z) => z.id === id),
    taleGroupsOf: () => [{ id: 'g1', name: 'Sale', status: 'live', startsAt: null, endsAt: null, position: 0, tales: [{}, {}] }],
    can: (_permission: string, projectId?: string) => role !== 'viewer' && (projectId ?? P1) === P1,
    roleNeeded: () => 'Needs the Publisher role or higher.',
    createZone: vi.fn(async (name: string) => {
      zones.update((z) => [...z, { ...zone, id: 'z2', name, slug: 'new' }]);
      return { message: '', field: null, zoneId: 'z2' };
    }),
    updateZone: vi.fn(async (id: string, change: { name?: string; slug?: string }) => {
      zones.update((z) => z.map((x) => (x.id === id ? { ...x, ...change } : x)));
      return { message: '', field: null };
    }),
  };
  const router = { url: '/zones', navigateByUrl: vi.fn(async (url: string) => ((router.url = url), true)) };
  const confirm = vi.fn(async () => answer);
  const deps = { store, auth: { user }, router, confirm } as unknown as DashboardToolDeps;
  const run = (name: string, input: Record<string, unknown> = {}, signedIn = true) => {
    const tool = dashboardWebMcpTools(deps, signedIn).find((t: WebMcpTool) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return Promise.resolve(tool.execute(input, agent));
  };
  return { deps, store, user, router, confirm, run };
}
const body = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);

describe('dashboard WebMCP tools', () => {
  it('lists only get_session and navigate when signed out', () => {
    const { deps } = setup();
    expect(dashboardWebMcpTools(deps, false).map((t) => t.name)).toEqual(['get_session', 'navigate']);
    expect(dashboardWebMcpTools(deps, true).map((t) => t.name)).toEqual([
      'get_session',
      'navigate',
      'list_projects',
      'list_zones',
      'get_zone',
      'list_tale_groups',
      'create_zone',
      'update_zone',
    ]);
  });

  it('reads what the signed-in user sees', async () => {
    const { run } = setup();
    expect(body(await run('get_session')).user).toEqual({ name: 'Ada', email: 'a@x.io', role: 'admin' });
    expect(body(await run('list_zones'))).toEqual([{ id: 'z1', name: 'Home', slug: 'home', frameType: 'bar' }]);
    expect(body(await run('list_tale_groups', { zoneId: 'z1' }))[0]).toMatchObject({ id: 'g1', taleCount: 2 });
    expect((await run('list_zones', { projectId: 'other' })).isError).toBe(true);
  });

  it('refuses a data tool after sign-out', async () => {
    const { run, user } = setup();
    user.set(null);
    const result = await run('list_zones');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('not signed in');
  });

  it('navigates only to allowed paths', async () => {
    const { run, router } = setup();
    expect(body(await run('navigate', { to: 'zones/abc-1' }))).toEqual({ url: '/zones/abc-1' });
    expect((await run('navigate', { to: 'zones/a?x=1' })).isError).toBe(true);
    expect((await run('navigate', { to: 'tales/t1/studio' })).isError).toBe(true);
    expect(router.navigateByUrl).toHaveBeenCalledTimes(1);
  });

  it('opens only the sign-in page when signed out', async () => {
    const { run, user } = setup();
    user.set(null);
    expect((await run('navigate', { to: 'zones' })).isError).toBe(true);
    expect((await run('navigate', { to: 'sign-in' })).isError).toBeUndefined();
  });

  it('creates a zone after the person allows it', async () => {
    const { run, confirm, store } = setup();
    const result = await run('create_zone', { name: 'Promo' });
    expect(confirm).toHaveBeenCalledOnce();
    expect(store.createZone).toHaveBeenCalledWith('Promo', P1, '');
    expect(body(result)).toEqual({ id: 'z2', name: 'Promo', slug: 'new' });
  });

  it('changes nothing when the person declines', async () => {
    const { run, store } = setup('publisher', false);
    const created = await run('create_zone', { name: 'Promo' });
    const updated = await run('update_zone', { zoneId: 'z1', name: 'Other' });
    expect(created.content[0].text).toBe('user declined');
    expect(updated.content[0].text).toBe('user declined');
    expect(store.createZone).not.toHaveBeenCalled();
    expect(store.updateZone).not.toHaveBeenCalled();
  });

  it('names the role needed and shows no dialog for a viewer', async () => {
    const { run, confirm, store } = setup('viewer');
    const created = await run('create_zone', { name: 'Promo' });
    const updated = await run('update_zone', { zoneId: 'z1', name: 'Other' });
    expect(created.content[0].text).toBe('Needs the Publisher role or higher.');
    expect(updated.isError).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(store.createZone).not.toHaveBeenCalled();
  });

  it('updates a zone after confirmation, showing before and after', async () => {
    const { run, confirm } = setup();
    const result = await run('update_zone', { zoneId: 'z1', slug: 'front' });
    expect(body(result)).toMatchObject({ id: 'z1', slug: 'front' });
    const request = (confirm.mock.calls[0] as unknown as [{ changes: string[] }])[0];
    expect(request.changes[0]).toContain('"home" to "front"');
    expect((await run('update_zone', { zoneId: 'z1', name: 'Home' })).isError).toBe(true);
  });
});
