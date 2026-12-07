import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertEmojiCheckSupported, DELIVERY_API_BASE, PUBLIC_MEDIA_BASE, SDK_BUNDLE_PATH } from '@taleart/contract';
import { isShippedPlaceholderSecretKey, parseSecretKey, SECRET_KEY_ENV, SimpleWebAuthnVerifier } from '@taleart/server-access';
import { eventSinkFromEnv } from '@taleart/server-analytics';
import { mediaStorageFromEnv } from '@taleart/server-storage';
import {
  continueTaleMediaMigration,
  DEFAULT_PROJECT_MEDIA_LIMITS,
  setTestElementTypesEnabled,
} from '@taleart/server-tales';
import { loadFrameTypeRegistry } from '@taleart/server-zones';
import { closeMcpStreams, createApp, MANAGEMENT_API_BASE } from './app';
import { seedDemoOnSetup } from './demo-seed';
import { USER_LIST_UPLOAD_DEADLINE_MS } from './http/user-lists.router';
import { defaultSdkFiles, hasKeptBuilds, sdkBuildsFromEnv, sdkBuildsStoreFromEnv, webSdkFileFromEnv } from './http/sdk.router';
import { relyingPartyFromEnv, secureCookiesFor } from './auth-config';
import { createPool, databasePoolMax } from './db';
import { limiterJobsNote, limiterSettingsFromEnv, limiterStoreFor } from './limiter-config';
import { backgroundJobs, scheduleJobs } from './jobs';
import { applyRuntimeFlags, processRolesFromEnv, runMigrateRole, schemaWatchFor } from './process-roles';
import { configureTestElementTypes } from './element-types-config';
import { cacheSecondsFromEnv } from './http/media';
import { ADDRESS_BACKSTOP_FACTOR, deliveryRateLimitFromEnv, trustProxyFromEnv } from './http/rate-limit';
import { MCP_ENV, mcpEnabledFromEnv } from './http/mcp.router';
import { type EnvContract, validateEnv } from './env-contract';
import { logLine } from './http/request-context';
import { METRICS_ENV, metricsFromEnv } from './http/metrics';
import { keepIdleConnectionsOpen } from './server-timeouts';
import { createShutdown, SHUTDOWN_DEADLINE_MS } from './shutdown';

/** How long a request may take to arrive whole (server.requestTimeout); above every upload deadline. */
const REQUEST_TIMEOUT_MS = 300_000;
if (USER_LIST_UPLOAD_DEADLINE_MS >= REQUEST_TIMEOUT_MS) throw new Error('The user list upload deadline must be under the request timeout');

// Structured JSON to stdout, one line per entry (spine logging convention); inside a request the line also carries its id.
const log = logLine;

async function start(): Promise<void> {
  // Emoji elements are checked with the RegExp v flag (Node.js 22 or later); without it the API does not start.
  assertEmojiCheckSupported();
  // The environment is checked against the contract the build copied next to main.js (AD-19), before
  // anything reads it: a bad value of a known variable stops the API, an unknown TALEART_ name warns.
  const contract = JSON.parse(readFileSync(join(__dirname, 'env-contract.json'), 'utf8')) as EnvContract;
  const report = validateEnv(process.env, contract);
  if (report.errors.length > 0) throw new Error(`Invalid environment (contract ${contract.contractVersion}):\n${report.errors.join('\n')}`);
  for (const warning of report.warnings) log('warn', warning);
  log('info', `env contract validated (version ${contract.contractVersion})`);
  // The process roles (AD-20) and the runtime flags are read first, in every role, so a bad value stops the
  // API at once and a task that does not migrate honours TALE_MEDIA_MIGRATION too.
  const roles = processRolesFromEnv(process.env);
  applyRuntimeFlags(process.env);
  log(
    'info',
    `Process roles: migrate ${roles.migrate}, jobs ${roles.jobs ? 'on' : 'off'}, sweep ${roles.sweep}${roles.sweep === 'off' ? '' : ` every ${roles.sweepIntervalHours} h`}, event partitioning ${roles.eventPartitioning}`,
  );
  // Read before anything starts, so a bad value stops the API with a clear error.
  // The Delivery API's limit per visitor (or per address without a visitor id) and per process:
  // DELIVERY_RATE_LIMIT_BURST (a whole number; 0 turns it off) and DELIVERY_RATE_LIMIT_PER_SECOND.
  // Each address also gets ADDRESS_BACKSTOP_FACTOR times that in all.
  const rateLimit = deliveryRateLimitFromEnv(process.env);
  // Behind reverse proxies, TRUST_PROXY makes the limit count the visitor's address rather than the
  // proxy's. Set exactly the proxies in front of the API: their number, or their addresses and ranges.
  // Left unset behind a proxy, every client is counted as the proxy's address and shares one backstop.
  const trustProxy = trustProxyFromEnv(process.env['TRUST_PROXY']);
  // The Web SDK bundle served at /sdk/v1/taleart.js: WEB_SDK_FILE, a .js file, else the one the build
  // copied next to main.js.
  const webSdkFile = webSdkFileFromEnv(process.env['WEB_SDK_FILE'], (p) => resolve(p)) ?? defaultSdkFiles(__dirname).bundleFile;
  // The last SDK_BUILDS_KEPT builds (5) stay at their pinned URLs, in SDK_BUILDS_DIR (default
  // .data/sdk-builds from the folder the API starts in) or, with MEDIA_STORAGE=s3, in the media store;
  // `off` keeps only the current one.
  const sdkBuildsConfig = sdkBuildsFromEnv(process.env, (p) => resolve(p));
  // The element-type registry's test-only types (Tale Studio R8): accepted only with
  // TALE_TEST_ELEMENT_TYPES=on, which is refused in production.
  configureTestElementTypes(process.env, setTestElementTypesEnabled, (msg) => log('warn', msg));
  // TALEART_METRICS=on needs TALEART_METRICS_TOKEN: read before the database, so a missing token stops the start.
  const metrics = metricsFromEnv(process.env);
  // LIMITER_STORE and TALEART_INSTANCES (AD-21): a declared fleet on the memory store stops the start here.
  const limiter = limiterSettingsFromEnv(process.env);
  const pool = createPool();
  // TALEART_MIGRATE: `auto` migrates here, `only` migrates and ends the process with 0 (no listening, no jobs),
  // `off` leaves the schema to a migrate task and checks its version row instead.
  if ((await runMigrateRole(pool, roles, log)) === 'done') return;
  const schema = schemaWatchFor(pool, log);
  await schema.check().catch((err) => log('warn', `Schema not current: ${err instanceof Error ? err.message : String(err)}`));
  // The build copies libs/contract/frame-types next to main.js. Read at every
  // start, so a new registry entry and schema need only a restart (AD-5).
  const frameTypes = loadFrameTypeRegistry(join(__dirname, 'frame-types'));

  // Media files live under MEDIA_DIR (default .data/media, from the folder the API starts in: the repo
  // root under nx serve), or in an S3 bucket with MEDIA_STORAGE=s3 (AD-22). The database holds only keys (AD-11).
  const { storage, description: mediaStorageNote } = await mediaStorageFromEnv(process.env);
  log('info', mediaStorageNote);

  // Passkeys are bound to RP_ID and RP_ORIGIN, the dashboard's domain and origin (AD-9).
  const rp = relyingPartyFromEnv();
  log('info', `Passkeys for ${rp.origin} (RP ID ${rp.id})`);
  const auth = {
    // Where the credential limiters keep their failure counters: this process (memory) or the database (postgres).
    limiterStore: limiterStoreFor(limiter.kind, pool),
    verifier: new SimpleWebAuthnVerifier(rp),
    secureCookies: secureCookiesFor(rp),
    dashboardOrigin: rp.origin,
    // Provider secrets (client secrets, the Apple key) are encrypted with TALEART_SECRET_KEY (32 bytes,
    // base64). Without a valid key the API runs, refuses to save a secret, and offers no provider.
    secretKey: parseSecretKey(process.env[SECRET_KEY_ENV]),
    // TALEART_SETUP_PASSWORD=true lets the first admin set up with a username and password (off by default).
    setupPassword: process.env['TALEART_SETUP_PASSWORD'] === 'true',
    // TALEART_SEED_DEMO=true fills the first admin's install with the demo project once setup is done
    // (only an install with that one user; the API calls itself on its own port). Off by default.
    onSetup:
      process.env['TALEART_SEED_DEMO'] === 'true' ?
        seedDemoOnSetup(pool, `http://127.0.0.1:${process.env['PORT'] || 3333}`, log)
      : undefined,
  };
  if (isShippedPlaceholderSecretKey(process.env[SECRET_KEY_ENV])) {
    log('warn', `${SECRET_KEY_ENV} is the public placeholder from .env.docker.example. Provider secrets are encrypted with a key anyone can read: generate a new one (openssl rand -base64 32) before real use.`);
  }
  if (auth.onSetup) log('info', 'Demo seed on: the first admin gets the Spring Campaign demo project after setup');
  if (auth.secretKey === null) {
    log(
      'info',
      process.env[SECRET_KEY_ENV]
        ? `Provider secrets off: ${SECRET_KEY_ENV} is not 32 bytes of base64`
        : `Provider secrets off: ${SECRET_KEY_ENV} is not set`,
    );
  }

  log(
    'info',
    limiter.kind === 'postgres' ?
      'Sign-in limits shared through the database (LIMITER_STORE=postgres)'
    : `Sign-in limits kept in this process (LIMITER_STORE=memory, ${limiter.instances} declared instance${limiter.instances === 1 ? '' : 's'})`,
  );

  const positive = (name: string): number | undefined => {
    const value = Number(process.env[name]);
    return process.env[name] && Number.isFinite(value) && value > 0 ? value : undefined;
  };

  const port = process.env['PORT'] || 3333;
  // Delivery media URLs are absolute and start with the API's public origin.
  const publicApiUrl = process.env['PUBLIC_API_URL'] || 'http://localhost:3333';
  log('info', `Public media at ${publicApiUrl}${PUBLIC_MEDIA_BASE}`);
  // A project's media caps (Tale Studio R5): PROJECT_MEDIA_MAX_FILES (500) and PROJECT_MEDIA_MAX_BYTES (2 GB).
  const media = {
    limits: {
      maxFiles: positive('PROJECT_MEDIA_MAX_FILES') ?? DEFAULT_PROJECT_MEDIA_LIMITS.maxFiles,
      maxBytes: positive('PROJECT_MEDIA_MAX_BYTES') ?? DEFAULT_PROJECT_MEDIA_LIMITS.maxBytes,
    },
  };
  // How long a CDN or browser may reuse public media and viewer-less zone answers without asking (AD-23); 0 revalidates every use.
  const mediaCacheSeconds = cacheSecondsFromEnv(process.env['MEDIA_CACHE_SECONDS']);
  const deliveryCacheSeconds = cacheSecondsFromEnv(process.env['DELIVERY_CACHE_SECONDS']);
  if (mediaCacheSeconds > 0) log('info', `Public media may be cached for ${mediaCacheSeconds} s, and served stale for ${mediaCacheSeconds} s more while revalidating (MEDIA_CACHE_SECONDS)`);
  if (deliveryCacheSeconds > 0) log('info', `Delivery zone answers without an external user ID may be cached for ${deliveryCacheSeconds} s (DELIVERY_CACHE_SECONDS)`);
  log('info', `Project media at most ${media.limits.maxFiles} files and ${media.limits.maxBytes} bytes each`);
  log(
    'info',
    rateLimit ?
      `Delivery API limited to ${rateLimit.burst} requests at once and ${rateLimit.perSecond} per second per visitor ` +
        `(per address without a visitor id), and ${ADDRESS_BACKSTOP_FACTOR} times that per address in all`
    : 'Delivery API rate limit off',
  );
  // The Web SDK bundle host pages load from <PUBLIC_API_URL>/sdk/v1/taleart.js (epic UX rework R13):
  // the build copies dist/libs/web-sdk/index.js next to main.js; WEB_SDK_FILE names another file.
  const sdkBuildsHome = sdkBuildsStoreFromEnv(process.env, storage, sdkBuildsConfig);
  const sdkBuildsStorage = sdkBuildsHome.store;
  const sdk = {
    bundleFile: webSdkFile,
    builds: sdkBuildsStorage,
    buildsPrefix: sdkBuildsHome.prefix,
    buildsKept: sdkBuildsConfig.buildsKept,
    warn: (msg: string, err?: unknown) => log('warn', msg, err),
  };
  log(
    'info',
    `Web SDK at ${publicApiUrl}${SDK_BUNDLE_PATH} from ${webSdkFile}${existsSync(webSdkFile) ? '' : ' (missing: answers 404 until it is built)'}`,
  );
  log(
    'info',
    sdkBuildsStorage ?
      `Web SDK pinned URLs: the last ${sdkBuildsConfig.buildsKept} builds, kept in ${sdkBuildsHome.where}`
    : 'Web SDK pinned URLs: the current build only (SDK_BUILDS_DIR=off)',
  );
  // Read before the app keeps the build it starts with: an empty folder in production means either
  // a first deploy or a folder that does not survive deploys (no volume), where pinned pages break.
  if (process.env['NODE_ENV'] === 'production' && sdkBuildsConfig.buildsDir && sdkBuildsStorage && !(await hasKeptBuilds(sdkBuildsStorage, sdkBuildsHome.prefix))) {
    log(
      'warn',
      sdkBuildsHome.prefix ?
        `The media store holds no earlier Web SDK builds under ${sdkBuildsHome.prefix}. Unless this is the first deploy, this is a different bucket or S3_PREFIX than before: pages pinned to earlier builds answer 404.`
      : `SDK_BUILDS_DIR ${sdkBuildsConfig.buildsDir} holds no earlier Web SDK builds. Unless this is the first deploy, it does not persist across deploys: put it on a volume, or pages pinned to earlier builds answer 404.`,
    );
  }
  // The MCP server (TALEART_MCP=off turns it off; on by default). Its tools call this process's own API
  // on loopback with the caller's token, never a host taken from a request.
  const mcpEnabled = mcpEnabledFromEnv(process.env[MCP_ENV]);
  log('info', mcpEnabled ? `MCP server on at /api/v1/mcp/sse (${MCP_ENV}=off turns it off)` : `MCP server off (${MCP_ENV}=off)`);
  // Where ingested analytics events are written (EVENT_SINK): inserted at once by default, or batched in
  // process; the buffered sink is flushed on shutdown below.
  const eventSink = eventSinkFromEnv(pool, process.env, log);
  log('info', `Analytics events: ${process.env['EVENT_SINK'] === 'buffered' ? 'buffered in process (EVENT_SINK=buffered)' : 'inserted at once (EVENT_SINK=direct)'}`);
  const app = createApp(
    pool,
    frameTypes,
    storage,
    auth,
    { publicApiUrl },
    { ...media, cacheSeconds: mediaCacheSeconds },
    { rateLimit, eventSink, cacheSeconds: deliveryCacheSeconds },
    sdk,
    {},
    { enabled: mcpEnabled, apiBase: `http://127.0.0.1:${port}${MANAGEMENT_API_BASE}` },
    { metrics, schema },
  );
  log('info', metrics ? `Metrics on at /metrics, for the bearer token (${METRICS_ENV}=on)` : `Metrics off (${METRICS_ENV}=off)`);
  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy);
    log('info', `Trusting X-Forwarded-For from ${JSON.stringify(trustProxy)}`);
  }
  const server = app.listen(port, () => {
    log('info', `Listening at http://localhost:${port}${MANAGEMENT_API_BASE}`);
    log('info', `Delivery API at http://localhost:${port}${DELIVERY_API_BASE}`);
  });
  server.on('error', (err) => log('error', 'server error', err));
  // A request must arrive whole within 300 s (Node's default, set here so it is not changed by
  // accident): the user list upload's own deadline (USER_LIST_UPLOAD_DEADLINE_MS, 280 s) stays under it.
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  // Idle connections outlive the proxy's own idle timeout; shutdown still closes them at once (shutdown.ts).
  keepIdleConnectionsOpen(server);

  // The start-up migration brings tales' media into their documents for at most 10 s (Tale Studio
  // R16); the rest is finished here, beside requests, by one process at a time, retried with backoff
  // while tales remain. Delivery composes any tale not yet done. Off with TALE_MEDIA_MIGRATION=off.
  const continuation = new AbortController();
  process.once('SIGTERM', () => continuation.abort());
  process.once('SIGINT', () => continuation.abort());
  // The background jobs (AD-20) run only with TALEART_JOBS=on, and once the schema row is current (a web task
  // started with TALEART_MIGRATE=off waits for the migrate task). Each job runs under its own advisory lock.
  let stopJobs = (): void => undefined;
  // A task started with TALEART_MIGRATE=off polls the schema row whatever its jobs setting, so its 503 gate opens by itself.
  const schemaCurrent = roles.migrate === 'off' ? schema.untilCurrent(continuation.signal) : Promise.resolve(true);
  if (roles.jobs) {
    void schemaCurrent.then((current) => {
      if (!current) return;
      continueTaleMediaMigration(pool, { signal: continuation.signal, log, poolMax: databasePoolMax() }).catch((err) =>
        log('error', 'tale media migration failed', err),
      );
      // Analytics events older than ANALYTICS_RETENTION_DAYS (400) are deleted once a day (analytics spec,
      // retention); orphan files are swept per TALEART_SWEEP. A missed run only keeps them a little longer.
      stopJobs = scheduleJobs(pool, backgroundJobs(pool, storage, roles, { limiterStore: limiter.kind }), { log });
    });
  } else {
    log('info', 'Background jobs off (TALEART_JOBS=off): this process serves requests only');
    const limiterNote = limiterJobsNote(limiter.kind, roles.jobs);
    if (limiterNote) log('warn', limiterNote);
  }

  // On shutdown the API stops taking requests first, ends the open MCP streams, then has SHUTDOWN_DEADLINE_MS
  // (20 s) to finish the requests in progress (spine AD-25).
  const shutdown = createShutdown({
    server,
    closeStreams: () => closeMcpStreams(app),
    flush: () => {
      stopJobs();
      return eventSink.close();
    },
    release: () => pool.end(),
    log,
    exit: (code) => process.exit(code),
    deadlineMs: SHUTDOWN_DEADLINE_MS,
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      shutdown(signal).catch((err) => {
        log('error', 'shutdown failed', err);
        process.exit(1);
      });
    });
  }
}

start().catch((err) => {
  log('error', 'startup failed', err);
  process.exit(1);
});
