import { Route } from '@angular/router';
import { ApiReferencePage } from './pages/api-reference';
import { ApiTokensPage } from './pages/api-tokens';
import { ConceptsPage } from './pages/concepts';
import { GettingStartedPage } from './pages/getting-started';
import { InstallPage } from './pages/install';
import { MovingPage } from './pages/moving';
import { NotFoundPage } from './pages/not-found';
import { TargetingPage } from './pages/targeting';
import { GuidesInstallPage } from './pages/guides-install';
import { GuidesCreateCampaignPage } from './pages/guides-create-campaign';
import { GuidesConnectWebsitePage } from './pages/guides-connect-website';
import { ZonesAndDisplaysPage } from './pages/zones-and-displays';
import { TaleGroupsAndTalesPage } from './pages/tale-groups-and-tales';
import { TaleStudioPage } from './pages/tale-studio';
import { InteractiveComponentsPage } from './pages/interactive-components';
import { ThemeAndFontsPage } from './pages/theme-and-fonts';
import { VisibilityPage } from './pages/visibility';
import { ProjectsAndTeamPage } from './pages/projects-and-team';
import { RolesAndPermissionsPage } from './pages/roles-and-permissions';
import { DockerPage } from './pages/docker';
import { SecurityPage } from './pages/security';
import { DemoDataPage } from './pages/demo-data';
import { CliPage } from './pages/cli';
import { McpPage } from './pages/mcp';
import { CoverageAndLimitsPage } from './pages/coverage-and-limits';

/** The docs' one canonical origin: no www, no trailing slash. Read by scripts/build-ai-files.mjs too. */
export const SITE_ORIGIN = 'https://taleart.lempert.site';

/** The browser title of a docs page. */
export const docsTitle = (title: string): string => `${title} · TaleArt docs`;

/**
 * The navigation's collapsible groups, in order. No group has a single page.
 */
export const DOCS_GROUPS = [
  'Introduction',
  'Installation',
  'Campaigns',
  'Workspace',
  'SDK guides',
  'Reference',
  'Legal',
] as const;

/**
 * The docs pages, grouped and in navigation order. Each is prerendered (`app.routes.server.ts`), except
 * The SDK guides and references, which load on demand: they carry more text than most pages.
 */
export const DOCS_PAGES: ReadonlyArray<
  {
    path: string;
    label: string;
    title: string;
    group: (typeof DOCS_GROUPS)[number];
    file: string;
    /** One sentence: the page's meta description, its llms.txt line and its Open Graph text. */
    description: string;
  } & Pick<
    Route,
    'component' | 'loadComponent'
  >
> = [
  {
    path: '',
    label: 'Getting started',
    title: 'Getting started',
    group: 'Introduction',
    file: 'getting-started',
    description: 'TaleArt is open-source software (Apache-2.0) that shows tales, full-screen pages of images, video and text, in spots called zones on a website or in an Android or iOS app. It is for teams that run a site or app and want to publish stories, promotions and polls from a dashboard. It is not a website builder: it adds zones to a site or app you already have, and you run it yourself.',
    component: GettingStartedPage,
  },
  {
    path: 'concepts',
    label: 'Concepts',
    title: 'Concepts',
    group: 'Introduction',
    file: 'concepts',
    description: 'The words the dashboard, the Web SDK and these docs use (project, zone, display, tale group, tale, zone key) and what each one means.',
    component: ConceptsPage,
  },
  {
    path: 'coverage-and-limits',
    label: 'Coverage and limits',
    title: 'Coverage and limits',
    group: 'Introduction',
    file: 'coverage-and-limits',
    description: 'What the TaleArt docs cover, and which features were not found in the current source.',
    component: CoverageAndLimitsPage,
  },
  {
    path: 'guides-install',
    label: 'Install TaleArt locally',
    title: 'Install TaleArt locally',
    group: 'Installation',
    file: 'guides-install',
    description: 'Install TaleArt from source on your machine: the database, the API and the dashboard, step by step.',
    component: GuidesInstallPage,
  },
  {
    path: 'docker',
    label: 'Install with Docker',
    title: 'Install with Docker',
    group: 'Installation',
    file: 'docker',
    description: 'Run TaleArt with one docker compose command: the database, the API, the dashboard and a proxy with automatic https, plus the environment variables.',
    component: DockerPage,
  },
  {
    path: 'demo-data',
    label: 'Demo data',
    title: 'Demo data',
    group: 'Installation',
    file: 'demo-data',
    description: 'Fill a new TaleArt install with a made-up furniture store campaign to try zones, tale groups, tales and a team.',
    component: DemoDataPage,
  },
  {
    path: 'security',
    label: 'Security and hardening',
    title: 'Security and hardening',
    group: 'Installation',
    file: 'security',
    description: 'The checklist for running TaleArt on a real server, to work through before you open the install to visitors or your team.',
    component: SecurityPage,
  },
  {
    path: 'scale-guide',
    label: 'Scale guide',
    title: 'Scale guide',
    group: 'Installation',
    file: 'scale-guide',
    description: 'How to run TaleArt beyond one Docker install: more than one API instance, media in object storage and a CDN in front.',
    loadComponent: () => import('./pages/scale-guide').then((m) => m.ScaleGuidePage),
  },
  {
    path: 'profile-comparison',
    label: 'Profile comparison',
    title: 'Profile comparison',
    group: 'Installation',
    file: 'profile-comparison',
    description: 'The ways to run TaleArt side by side: the two AWS deployment profiles and your own host, with what each switch does.',
    loadComponent: () => import('./pages/profile-comparison').then((m) => m.ProfileComparisonPage),
  },
  {
    path: 'install',
    label: 'Install a zone',
    title: 'Install a zone',
    group: 'Installation',
    file: 'install',
    description: 'Show a TaleArt zone on a web page with the Web SDK script and the zone key from the zone Install tab.',
    component: InstallPage,
  },
  {
    path: 'guides-connect-website',
    label: 'Connect a website',
    title: 'Connect a website',
    group: 'Installation',
    file: 'guides-connect-website',
    description: 'Connect a website to TaleArt: issue a zone key on the zone Install tab and place the zone on a page.',
    component: GuidesConnectWebsitePage,
  },
  {
    path: 'guides-create-campaign',
    label: 'Create a campaign',
    title: 'Create a campaign',
    group: 'Campaigns',
    file: 'guides-create-campaign',
    description: 'Create a first campaign: a zone on your site that shows tale groups, each made of tales.',
    component: GuidesCreateCampaignPage,
  },
  {
    path: 'zones-and-displays',
    label: 'Zones and displays',
    title: 'Zones and displays',
    group: 'Campaigns',
    file: 'zones-and-displays',
    description: 'A zone is one spot on your site that holds one display, a stories bar or a promo banner; how to create and configure zones.',
    component: ZonesAndDisplaysPage,
  },
  {
    path: 'tale-groups-and-tales',
    label: 'Tale groups and tales',
    title: 'Tale groups and tales',
    group: 'Campaigns',
    file: 'tale-groups-and-tales',
    description: 'A tale group is one circle in a bar or one card in a banner, and a tale is one full-screen page inside it; how to create, order and schedule them.',
    component: TaleGroupsAndTalesPage,
  },
  {
    path: 'tale-studio',
    label: 'Tale Studio',
    title: 'Tale Studio',
    group: 'Campaigns',
    file: 'tale-studio',
    description: 'Tale Studio is the TaleArt editor for one tale and the elements on it.',
    component: TaleStudioPage,
  },
  {
    path: 'interactive-components',
    label: 'Interactive components',
    title: 'Interactive components',
    group: 'Campaigns',
    file: 'interactive-components',
    description: 'The six elements of a tale: poll, quiz, rating, reaction, countdown and promo code, and how their answers are counted.',
    component: InteractiveComponentsPage,
  },
  {
    path: 'theme-and-fonts',
    label: 'Theme and fonts',
    title: 'Theme and fonts',
    group: 'Campaigns',
    file: 'theme-and-fonts',
    description: 'Set how stories bars and promo banners look with a project theme and fonts.',
    component: ThemeAndFontsPage,
  },
  {
    path: 'visibility',
    label: 'Visibility and troubleshooting',
    title: 'Visibility and troubleshooting',
    group: 'Campaigns',
    file: 'visibility',
    description: 'Why a zone, tale group or tale is or is not visible on your site, and how to troubleshoot it.',
    component: VisibilityPage,
  },
  {
    path: 'targeting',
    label: 'Targeting',
    title: 'Targeting',
    group: 'Campaigns',
    file: 'targeting',
    description: 'Show a tale group to some viewers only, by targeting tags, user lists or viewer properties.',
    component: TargetingPage,
  },
  {
    path: 'guides/analytics',
    label: 'Read your analytics',
    title: 'Read your analytics',
    group: 'Campaigns',
    file: 'analytics-guide',
    description: 'Read a zone Analytics tab step by step: the period, the metric tiles, the chart, the tables and the opt-out.',
    loadComponent: () => import('./pages/analytics-guide').then((m) => m.AnalyticsGuidePage),
  },
  {
    path: 'projects-and-team',
    label: 'Projects, team and sign-in',
    title: 'Projects, team and sign-in',
    group: 'Workspace',
    file: 'projects-and-team',
    description: 'How a TaleArt project holds zones, tale groups, themes, fonts and user lists, and how to invite your team and set up sign-in.',
    component: ProjectsAndTeamPage,
  },
  {
    path: 'roles-and-permissions',
    label: 'Roles and permissions',
    title: 'Roles and permissions',
    group: 'Workspace',
    file: 'roles-and-permissions',
    description: 'The four project roles (Viewer, Editor, Publisher, Admin), what each can see and change, and the change history.',
    component: RolesAndPermissionsPage,
  },
  {
    path: 'guides/sign-in-methods',
    label: 'Sign-in methods',
    title: 'Sign-in methods',
    group: 'Workspace',
    file: 'sign-in-methods-guide',
    description: 'Turn on sign-in for TaleArt with a passkey, a username and password, or an identity provider such as Google, Apple or OpenID Connect.',
    loadComponent: () => import('./pages/sign-in-methods-guide').then((m) => m.SignInMethodsGuidePage),
  },
  {
    path: 'guides/web',
    label: 'Web guide',
    title: 'Web guide',
    group: 'SDK guides',
    file: 'web-guide',
    description: 'Put a TaleArt zone on a web page with the Web SDK: the zone key, the script, the element, options, hooks and a test.',
    loadComponent: () => import('./pages/web-guide').then((m) => m.WebGuidePage),
  },
  {
    path: 'guides/no-backend',
    label: 'Use without a backend',
    title: 'Use without a backend',
    group: 'SDK guides',
    file: 'no-backend',
    description: 'Show tales with the Web SDK on a page with no TaleArt server by passing the zone JSON yourself.',
    loadComponent: () => import('./pages/no-backend').then((m) => m.NoBackendPage),
  },
  {
    path: 'android-guide',
    label: 'Android guide',
    title: 'Android guide',
    group: 'SDK guides',
    file: 'android-guide',
    description: 'Show a TaleArt zone in an Android app with the Android SDK, as a view for XML layouts or a Jetpack Compose composable.',
    loadComponent: () => import('./pages/android-guide').then((m) => m.AndroidGuidePage),
  },
  {
    path: 'web-sdk-security',
    label: 'Web SDK: CSP and analytics',
    title: 'Web SDK: CSP and analytics',
    group: 'SDK guides',
    file: 'web-sdk-security',
    description: 'The Content Security Policy directives the TaleArt Web SDK needs, and how to turn off its analytics.',
    loadComponent: () => import('./pages/web-sdk-security').then((m) => m.WebSdkSecurityPage),
  },
  {
    path: 'ios-guide',
    label: 'iOS guide',
    title: 'iOS guide',
    group: 'SDK guides',
    file: 'ios-guide',
    description: 'Show a TaleArt zone in an iOS app with the iOS SDK, as a UIKit view controller or a SwiftUI view.',
    loadComponent: () => import('./pages/ios-guide').then((m) => m.IosGuidePage),
  },
  {
    path: 'reference/web-sdk',
    label: 'Web SDK reference',
    title: 'Web SDK reference',
    group: 'Reference',
    file: 'web-sdk-reference',
    description: 'Reference for the TaleArt Web SDK (@lempert/taleart): the element, page options, functions, texts, hooks and DOM events.',
    loadComponent: () => import('./pages/web-sdk-reference').then((m) => m.WebSdkReferencePage),
  },
  {
    path: 'reference/performance',
    label: 'Performance',
    title: 'Performance',
    group: 'Reference',
    file: 'web-performance',
    description: 'The TaleArt Web SDK size budget, what it loads and when, and how to check the numbers yourself.',
    loadComponent: () => import('./pages/web-performance').then((m) => m.WebPerformancePage),
  },
  {
    path: 'reference/android-sdk',
    label: 'Android SDK reference',
    title: 'Android SDK reference',
    group: 'Reference',
    file: 'android-sdk-reference',
    description: 'Reference for the TaleArt Android SDK: its classes, members, hooks and texts.',
    loadComponent: () => import('./pages/android-sdk-reference').then((m) => m.AndroidSdkReferencePage),
  },
  {
    path: 'reference/ios-sdk',
    label: 'iOS SDK reference',
    title: 'iOS SDK reference',
    group: 'Reference',
    file: 'ios-sdk-reference',
    description: 'Reference for the TaleArt iOS SDK: its classes, members, hooks and texts.',
    loadComponent: () => import('./pages/ios-sdk-reference').then((m) => m.IosSdkReferencePage),
  },
  {
    path: 'reference/analytics',
    label: 'Analytics reference',
    title: 'Analytics reference',
    group: 'Reference',
    file: 'analytics-reference',
    description: 'What the zone Analytics tab counts, how the Web SDK sends events, what is stored and never sent, and the API endpoints behind the numbers.',
    loadComponent: () => import('./pages/analytics-reference').then((m) => m.AnalyticsReferencePage),
  },
  {
    path: 'reference/sign-in-methods',
    label: 'Sign-in methods reference',
    title: 'Sign-in methods reference',
    group: 'Reference',
    file: 'sign-in-methods-reference',
    description: 'Reference for TaleArt sign-in methods: configuration, environment variables, endpoints, error codes and security properties.',
    loadComponent: () => import('./pages/sign-in-methods-reference').then((m) => m.SignInMethodsReferencePage),
  },
  {
    path: 'api-reference',
    label: 'API reference',
    title: 'API reference',
    group: 'Reference',
    file: 'api-reference',
    description: 'Every TaleArt Management and Delivery API operation with its parameters, schemas and examples.',
    component: ApiReferencePage,
  },
  {
    path: 'api-tokens',
    label: 'API tokens',
    title: 'API tokens',
    group: 'Reference',
    file: 'api-tokens',
    description: 'How a personal API token lets a script or the TaleArt command-line tool call the Management API as you.',
    component: ApiTokensPage,
  },
  {
    path: 'cli',
    label: 'Command-line tool',
    title: 'Command-line tool',
    group: 'Reference',
    file: 'cli',
    description: 'The taleart command-line tool drives the Management API from a terminal or a script with an API token.',
    component: CliPage,
  },
  {
    path: 'mcp',
    label: 'MCP server',
    title: 'MCP server',
    group: 'Reference',
    file: 'mcp',
    description: 'The TaleArt Model Context Protocol (MCP) server lets an MCP client work with your projects with an API token.',
    component: McpPage,
  },
  {
    path: 'operator-release-notes',
    label: 'Operator release notes',
    title: 'Operator release notes',
    group: 'Reference',
    file: 'operator-release-notes',
    description: 'What changed for the person who runs TaleArt: environment contract versions and operator-facing changes.',
    loadComponent: () => import('./pages/operator-release-notes').then((m) => m.OperatorReleaseNotesPage),
  },
  {
    path: 'moving-from-stages',
    label: 'Stages and zone keys',
    title: 'Stages and zone keys',
    group: 'Reference',
    file: 'moving',
    description: 'What the zone rework did to stages, frames and presets, and how to move a page that still uses the old markup to zone keys.',
    component: MovingPage,
  },
  {
    path: 'legal/terms',
    label: 'Terms of service',
    title: 'Terms of service',
    group: 'Legal',
    file: 'legal-terms',
    description: 'The terms for using the TaleArt documentation site, the software, the SDKs and a TaleArt workspace.',
    loadComponent: () => import('./pages/legal-terms').then((m) => m.LegalTermsPage),
  },
  {
    path: 'legal/privacy',
    label: 'Privacy policy',
    title: 'Privacy policy',
    group: 'Legal',
    file: 'legal-privacy',
    description: 'What TaleArt collects, why, for how long, who is responsible, and how to ask for your data to be corrected or deleted.',
    loadComponent: () => import('./pages/legal-privacy').then((m) => m.LegalPrivacyPage),
  },
  {
    path: 'legal/accessibility',
    label: 'Accessibility statement',
    title: 'Accessibility statement',
    group: 'Legal',
    file: 'legal-accessibility',
    description: 'The TaleArt accessibility statement: the WCAG 2.2 level AA target, what the checks show, known gaps and how to report a problem.',
    loadComponent: () => import('./pages/legal-accessibility').then((m) => m.LegalAccessibilityPage),
  },
];

/**
 * The short SDK guides were replaced by the detailed guides above. Their old addresses redirect to them.
 * Angular redirects inside the app; a static host without a route for an old path serves the not-found page,
 * which boots the app and follows the redirect (see `finish-pages.mjs`).
 */
export const RETIRED_PAGES: ReadonlyArray<{ from: string; to: string }> = [
  { from: 'guides-web-sdk', to: 'guides/web' },
  { from: 'guides-android-sdk', to: 'android-guide' },
  { from: 'guides-ios-sdk', to: 'ios-guide' },
];

/** The prerendered "not found" page, which a static host serves for any other path. */
export const NOT_FOUND_PATH = 'not-found';

export const appRoutes: Route[] = [
  ...DOCS_PAGES.map(({ path, title, component, loadComponent }) => ({
    path,
    title: docsTitle(title),
    ...(component ? { component } : { loadComponent }),
  })),
  ...RETIRED_PAGES.map(({ from, to }) => ({ path: from, redirectTo: to, pathMatch: 'full' as const })),
  { path: NOT_FOUND_PATH, title: 'Page not found · TaleArt docs', component: NotFoundPage },
  { path: '**', title: 'Page not found · TaleArt docs', component: NotFoundPage },
];
