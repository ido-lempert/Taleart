import type { Router } from '@angular/router';
import { toolError, toolResult, type WebMcpAgent, type WebMcpResult, type WebMcpTool } from '@taleart/web-mcp';
import type { AuthStore } from './auth';
import type { DashboardStore } from './dashboard.store';
import type { ConfirmRequest } from './web-mcp-confirm';

/** What the tools use: the dashboard's own stores and router, and the confirmation dialog. */
export interface DashboardToolDeps {
  store: DashboardStore;
  auth: AuthStore;
  router: Router;
  confirm: (request: ConfirmRequest) => Promise<boolean>;
}

const ID = '[0-9A-Za-z_-]+';
/** The pages `navigate` may open: the shell's own routes (not Tale Studio, which saves and asks on leaving). */
const ROUTES: readonly RegExp[] = [
  /^zones$/,
  new RegExp(`^zones/${ID}$`),
  /^tale-groups$/,
  /^audience$/,
  /^projects$/,
  new RegExp(`^projects/${ID}/(theme|fonts)$`),
  /^settings\/(api-tokens|team|profile|my-sign-in-methods|users|sign-in-methods)$/,
];

/** The tool lists are plain JSON; a string input is trimmed, anything else is absent. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

const NOT_SIGNED_IN = 'not signed in';

/** The dashboard's WebMCP tools for the state of the session: signed out has two, signed in has all of them. */
export function dashboardWebMcpTools(deps: DashboardToolDeps, signedIn: boolean): WebMcpTool[] {
  const { store, auth, router, confirm } = deps;

  /** A data tool: refused when the session ended since the tool was listed. */
  const guarded = (run: (input: Record<string, unknown>) => WebMcpResult): WebMcpTool['execute'] => (input) =>
    auth.user() ? run(input) : toolError(NOT_SIGNED_IN);

  /** The project a tool is about: the one named (which the user must see) or the selected one. */
  const projectOf = (input: Record<string, unknown>) => {
    const id = text(input['projectId']) ?? store.selectedProjectId();
    return store.projects().find((p) => p.id === id);
  };

  /** Asks the person in the page; the agent's own interaction hook when it has one. */
  const approve = (agent: WebMcpAgent, request: ConfirmRequest): Promise<boolean> =>
    typeof agent?.requestUserInteraction === 'function'
      ? agent.requestUserInteraction(() => confirm(request))
      : confirm(request);

  const tools: WebMcpTool[] = [
    {
      name: 'get_session',
      description: 'Says whether someone is signed in to the dashboard, who, and which project is selected.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: () => {
        const user = auth.user();
        if (!user) return toolResult({ signedIn: false });
        const project = store.selectedProject();
        return toolResult({
          signedIn: true,
          user: { name: user.name, email: user.email, role: user.role },
          selectedProject: project ? { id: project.id, name: project.name, role: project.role } : null,
          url: router.url,
        });
      },
    },
    {
      name: 'navigate',
      description:
        'Opens a dashboard page. Paths: zones, zones/<zoneId>, tale-groups, audience, projects, projects/<projectId>/theme, projects/<projectId>/fonts, settings/api-tokens, settings/team, settings/profile, settings/my-sign-in-methods, settings/users, settings/sign-in-methods (the last two for admins). Signed out: sign-in.',
      inputSchema: {
        type: 'object',
        properties: { to: { type: 'string', description: 'The page, such as "zones" or "zones/<zoneId>".' } },
        required: ['to'],
      },
      async execute(input) {
        const to = (text(input['to']) ?? '').replace(/^\/+|\/+$/g, '');
        const allowed = auth.user() ? ROUTES.some((route) => route.test(to)) : to === 'sign-in';
        if (!allowed) return toolError(`Not an allowed page: "${to}". See the tool description for the allowed paths.`);
        const done = await router.navigateByUrl(`/${to}`);
        if (!done) return toolError(`Could not open "${to}".`);
        // A guard or redirect may have sent the user elsewhere: say where they really are.
        return router.url.split(/[?#]/)[0] === `/${to}`
          ? toolResult({ url: router.url })
          : toolError(`"${to}" was not opened; the app went to "${router.url}" instead.`);
      },
    },
  ];
  if (!signedIn) return tools;

  tools.push(
    {
      name: 'list_projects',
      description: 'Lists the projects the signed-in user can see, with their role in each.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: guarded(() =>
        toolResult(
          store.projects().map((p) => ({ id: p.id, name: p.name, role: p.role, selected: p.id === store.selectedProjectId() })),
        ),
      ),
    },
    {
      name: 'list_zones',
      description: "Lists a project's zones: id, name, slug and display (frame) type. Defaults to the selected project.",
      inputSchema: { type: 'object', properties: { projectId: { type: 'string' } } },
      annotations: { readOnlyHint: true },
      execute: guarded((input) => {
        const project = projectOf(input);
        if (!project) return toolError('Unknown project. Use list_projects.');
        return toolResult(
          store
            .zones()
            .filter((z) => z.projectId === project.id)
            .map((z) => ({ id: z.id, name: z.name, slug: z.slug, frameType: z.frame?.type ?? null })),
        );
      }),
    },
    {
      name: 'get_zone',
      description: 'One zone: id, name, slug, project, display type and settings, and whether it shows anything now.',
      inputSchema: { type: 'object', properties: { zoneId: { type: 'string' } }, required: ['zoneId'] },
      annotations: { readOnlyHint: true },
      execute: guarded((input) => {
        const zone = store.zone(text(input['zoneId']) ?? '');
        if (!zone) return toolError('Unknown zone. Use list_zones.');
        return toolResult({
          id: zone.id,
          name: zone.name,
          slug: zone.slug,
          projectId: zone.projectId,
          frame: zone.frame ? { type: zone.frame.type, settings: zone.frame.settings } : null,
          visible: zone.visibility.visible,
          taleGroupCount: store.taleGroupsOf(zone.id).length,
        });
      }),
    },
    {
      name: 'list_tale_groups',
      description: "Lists the tale groups placed in a zone, in the zone's order: id, name, status, schedule and tale count.",
      inputSchema: { type: 'object', properties: { zoneId: { type: 'string' } }, required: ['zoneId'] },
      annotations: { readOnlyHint: true },
      execute: guarded((input) => {
        const zone = store.zone(text(input['zoneId']) ?? '');
        if (!zone) return toolError('Unknown zone. Use list_zones.');
        return toolResult(
          store.taleGroupsOf(zone.id).map((g) => ({
            id: g.id,
            name: g.name,
            status: g.status,
            startsAt: g.startsAt,
            endsAt: g.endsAt,
            position: g.position,
            taleCount: g.tales.length,
          })),
        );
      }),
    },
    {
      name: 'create_zone',
      description:
        'Creates a zone in a project (the selected one by default). The person is asked to confirm in the page first; nothing changes unless they allow it.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          slug: { type: 'string', description: 'Optional: lowercase words joined by hyphens. Made from the name when empty.' },
          projectId: { type: 'string' },
        },
        required: ['name'],
      },
      async execute(input, agent) {
        if (!auth.user()) return toolError(NOT_SIGNED_IN);
        const name = text(input['name']);
        if (!name) return toolError('Give the zone a name.');
        const project = projectOf(input);
        if (!project) return toolError('Unknown project. Use list_projects.');
        if (!store.can('zones.manage', project.id)) return toolError(store.roleNeeded('zones.manage'));
        const slug = text(input['slug']) ?? '';
        const allowed = await approve(agent, {
          title: 'Allow the assistant to create a zone?',
          changes: [`Create the zone "${name}" in the project "${project.name}".`, slug ? `Slug: ${slug}` : 'The slug is made from the name.'],
          allowLabel: 'Create zone',
        });
        if (!allowed) return toolError('user declined');
        // The role is read again: the answer can come minutes later.
        if (!auth.user() || !store.can('zones.manage', project.id)) return toolError(store.roleNeeded('zones.manage'));
        const result = await store.createZone(name, project.id, slug);
        if (result.message || !result.zoneId) return toolError(result.message || 'The zone was not created.');
        const zone = store.zone(result.zoneId);
        return toolResult({ id: result.zoneId, name: zone?.name ?? name, slug: zone?.slug ?? null });
      },
    },
    {
      name: 'update_zone',
      description:
        "Renames a zone or changes its slug. The person is asked to confirm in the page first; nothing changes unless they allow it.",
      inputSchema: {
        type: 'object',
        properties: { zoneId: { type: 'string' }, name: { type: 'string' }, slug: { type: 'string' } },
        required: ['zoneId'],
      },
      async execute(input, agent) {
        if (!auth.user()) return toolError(NOT_SIGNED_IN);
        const zone = store.zone(text(input['zoneId']) ?? '');
        if (!zone) return toolError('Unknown zone. Use list_zones.');
        const name = text(input['name']);
        const slug = text(input['slug']);
        const change = { ...(name !== undefined && name !== zone.name && { name }), ...(slug !== undefined && slug !== zone.slug && { slug }) };
        if (Object.keys(change).length === 0) return toolError('Give a new name or slug that differs from the current one.');
        if (!store.can('zones.manage', zone.projectId)) return toolError(store.roleNeeded('zones.manage'));
        const changes: string[] = [];
        if (change.name) changes.push(`Name: "${zone.name}" to "${change.name}"`);
        if (change.slug) changes.push(`Slug: "${zone.slug}" to "${change.slug}". A host page that names the old slug stops showing this zone.`);
        const allowed = await approve(agent, {
          title: `Allow the assistant to change the zone "${zone.name}"?`,
          changes,
          allowLabel: 'Save changes',
        });
        if (!allowed) return toolError('user declined');
        if (!auth.user() || !store.can('zones.manage', zone.projectId)) return toolError(store.roleNeeded('zones.manage'));
        const result = await store.updateZone(zone.id, change);
        if (result.message) return toolError(result.message);
        const saved = store.zone(zone.id);
        return toolResult({ id: zone.id, name: saved?.name, slug: saved?.slug });
      },
    },
  );
  // The read tools check the session on every call; the write tools above do the same themselves.
  return tools;
}
