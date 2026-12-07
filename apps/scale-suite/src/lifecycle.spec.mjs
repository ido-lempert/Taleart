import { Agent, request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createGroup, createZone } from './content.mjs';
import { tearDown, bucketOf, call, cleanUp, connect, createDatabase, runToEnd, setupAdmin, sleep, startInstance, until, workFolder } from './harness.mjs';

// Checks 7, 8 and 9 (spine AD-20, AD-24, AD-25): what a real process does when it is stopped, and how real processes
// share the background jobs. One migrate task first, then web tasks with TALEART_MIGRATE=off.
const scale = inject('scale');
const suite = scale.skip ? describe.skip : describe;

/** The beacon of the Web SDK: one impression of a group placed in the zone, sent with the zone key. */
const beacon = (base, key, groupId, visitor) =>
  call(base, 'POST', '/delivery/v1/events', {
    token: key,
    headers: { 'x-taleart-visitor': visitor },
    json: { events: [{ type: 'impression', groupId, at: new Date().toISOString() }] },
  });

/** Opens the MCP SSE stream with a token and resolves once the server has sent its `endpoint` event. */
function openMcpStream(base, token) {
  return new Promise((resolve, reject) => {
    const req = request(`${base}/api/v1/mcp/sse`, { timeout: 15_000, headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`The MCP stream answered ${res.statusCode}`));
      let seen = '';
      const stream = { res, ended: new Promise((done) => res.once('close', () => done(Date.now()))) };
      res.on('data', (chunk) => {
        seen += chunk;
        if (seen.includes('event: endpoint')) resolve(stream);
      });
      res.on('error', () => undefined);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('The MCP stream sent no endpoint event within 15 s')));
    req.end();
  });
}

suite(scale.skip ?? 'lifecycle and jobs', () => {
  const prefix = `scale-life-${Date.now()}`;
  const started = [];
  let db;
  let bucket;
  let work;
  let main;
  let admin;
  let scope;
  let group;
  let options;

  beforeAll(async () => {
    db = await createDatabase(scale);
    bucket = bucketOf(scale, prefix);
    work = workFolder('life');
    options = (overrides = {}) => ({ db, scale, prefix, overrides: { SDK_BUILDS_DIR: 'off', TALEART_MIGRATE: 'off', ...overrides } });
    const migrate = await runToEnd('migrate', options({ TALEART_MIGRATE: 'only', TALEART_JOBS: 'off' }));
    if (migrate.code !== 0) throw new Error(`The migrate task exited ${migrate.code}:\n${migrate.instance.tail(15)}`);
    main = await startInstance('main', options({ TALEART_JOBS: 'off' }));
    started.push(main);
    admin = await setupAdmin(main.base);
    scope = await createZone(main.base, admin.cookie, 'Life');
    group = (await createGroup(main.base, admin.cookie, scope, { name: 'Life group', live: false })).group;
  });
  afterAll(() => tearDown(() => cleanUp(started), () => bucket?.clear(), () => db?.drop(), () => work?.remove()));

  it('SIGTERM with an open MCP SSE stream: the process closes the stream and exits 0 within 20 s (check 7)', async () => {
    const token = await call(main.base, 'POST', '/api/v1/api-tokens', { json: { name: 'scale suite', readOnly: false, projectIds: null, expiresAt: null }, cookie: admin.cookie });
    expect(token.status, `a signed-in admin makes an API token: ${token.text.slice(0, 200)}`).toBe(201);
    const secret = token.json?.token ?? token.json?.secret;
    expect(secret, `the token answer carries the secret: ${Object.keys(token.json ?? {})}`).toMatch(/^tat_/);

    const target = await startInstance('sigterm-mcp', options({ TALEART_JOBS: 'off' }));
    started.push(target);
    expect(target.text(), 'the MCP server is on by default').toContain('MCP server on at /api/v1/mcp/sse');
    const stream = await openMcpStream(target.base, secret);

    const end = await target.stop('SIGTERM');
    expect(end.signal, `the process must end by itself, not by a signal (${end.signal})`).toBeNull();
    expect(end.code, `SIGTERM with an open MCP stream must exit 0, got ${end.code}:\n${target.tail(15)}`).toBe(0);
    expect(end.ms, `the process must exit within the 20 s shutdown deadline, took ${end.ms} ms`).toBeLessThan(20_000);
    expect(target.text(), 'the shutdown is logged').toContain('Stopping on SIGTERM');
    expect(target.text(), 'the deadline was not what ended it').not.toContain('Shutdown deadline');
  });

  it('keeps an idle connection for a proxy to reuse, and SIGTERM with it open still exits 0 at once', async () => {
    const target = await startInstance('keep-alive', options({ TALEART_JOBS: 'off' }));
    started.push(target);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const health = () =>
      new Promise((resolve, reject) => {
        const req = request(`${target.base}/api/v1/health`, { agent }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, keepAlive: res.headers['keep-alive'], reused: req.reusedSocket }));
        });
        req.on('error', reject);
        req.end();
      });
    try {
      expect((await health()).keepAlive, "above the load balancer's idle timeout").toBe('timeout=130');
      // Node's default would have closed the connection by now (5 s and its 1 s margin).
      await sleep(7000);
      expect(await health()).toMatchObject({ status: 200, reused: true });
      const end = await target.stop('SIGTERM');
      expect(end.code, `SIGTERM with an idle connection must exit 0:\n${target.tail(15)}`).toBe(0);
      expect(end.ms, 'the idle connection is closed, not waited for').toBeLessThan(5000);
    } finally {
      agent.destroy();
    }
  });

  it('with EVENT_SINK=buffered a beacon through one instance is flushed on SIGTERM and visible through another (check 9)', async () => {
    const buffered = await startInstance('buffered', options({ TALEART_JOBS: 'off', EVENT_SINK: 'buffered', EVENT_FLUSH_INTERVAL_MS: '3600000' }));
    started.push(buffered);
    const visitor = randomUUID();
    const sent = await beacon(buffered.base, scope.key, group.id, visitor);
    expect(sent.status, `the beacon is accepted: ${sent.text}`).toBe(202);
    expect(sent.json?.accepted ?? sent.json, `the beacon's event was kept: ${sent.text}`).toBeTruthy();

    const client = await connect(db);
    try {
      const count = async () => Number((await client.query('SELECT count(*) AS n FROM analytics_events WHERE zone_id = $1', [scope.zone.id])).rows[0].n);
      expect(await count(), 'a buffered event is not in the database before the flush (the interval is an hour)').toBe(0);

      const end = await buffered.stop('SIGTERM');
      expect(end.code, `SIGTERM must exit 0 after flushing, got ${end.code}:\n${buffered.tail(15)}`).toBe(0);
      expect(await count(), 'the event was written to the database when the instance stopped').toBe(1);
    } finally {
      await client.end();
    }

    const metrics = await call(main.base, 'GET', `/api/v1/zones/${scope.zone.id}/analytics?period=7d`, { cookie: admin.cookie });
    expect(metrics.status, `the analytics API answers through another instance: ${metrics.text.slice(0, 200)}`).toBe(200);
    expect(JSON.stringify(metrics.json), `the analytics API counts the flushed impression: ${metrics.text.slice(0, 400)}`).toMatch(/"impressions":\s*1\b/);
  });

  it('jobs run once: while another session holds the retention job lock no instance runs it, afterwards exactly one does (check 8)', async () => {
    // The orphan sweepers' first run comes at a random time up to five minutes after the start, and their interval
    // is hours, so no variable of the contract makes a sweeper run in the suite's time. The analytics retention job runs
    // at start under the advisory lock `taleart:job:analytics-layout`, which is observable: an event older than the
    // retention (400 days) is deleted by whichever instance runs the job, and logged by that one only.
    const client = await connect(db);
    const locker = await connect(db);
    const lockKey = "hashtextextended('taleart:job:analytics-layout', 0)";
    try {
      await client.query(
        `INSERT INTO analytics_events (project_id, zone_id, group_id, type, visitor_hash, at)
         VALUES ($1, $2, $3, 'impression', repeat('a', 64), now() - interval '500 days')`,
        [scope.project.id, scope.zone.id, group.id],
      );
      const old = async () => Number((await client.query("SELECT count(*) AS n FROM analytics_events WHERE at < now() - interval '400 days'")).rows[0].n);
      expect(await old(), 'one expired event is waiting for the retention job').toBe(1);

      await locker.query(`SELECT pg_advisory_lock(${lockKey})`);
      const j1 = await startInstance('jobs-1', options({ TALEART_JOBS: 'on', TALEART_SWEEP: 'dry-run' }));
      started.push(j1);
      const j2 = await startInstance('jobs-2', options({ TALEART_JOBS: 'on', TALEART_SWEEP: 'dry-run' }));
      started.push(j2);
      for (const instance of [j1, j2]) expect(instance.text(), `${instance.label} runs the jobs`).toContain('jobs on, sweep dry-run');

      // Nothing happens that could be waited for: the question is that nothing is deleted while the lock is held. Both
      // instances retry every 2 s, so six seconds are three tries each. This window is what proves the lock; after the
      // release the single log line shows one instance did the work, but a row delete alone would also give that.
      await sleep(6000);
      expect(await old(), 'while the lock is held by another session, neither instance may run the retention job').toBe(1);

      await locker.query(`SELECT pg_advisory_unlock(${lockKey})`);
      await until('the expired event to be deleted once the lock is free', async () => (await old()) === 0, { ms: 30_000 });
      await until('the deleting instance to log its run', () => [j1, j2].some((i) => i.lines.some((l) => l.includes('Deleted 1 analytics event'))), { ms: 10_000 });
      const logging = [j1, j2].filter((instance) => instance.lines.some((line) => line.includes('Deleted 1 analytics event')));
      expect(logging.map((instance) => instance.label), 'exactly one instance logs the retention run').toHaveLength(1);
      for (const instance of [j1, j2]) {
        expect(instance.lines.filter((line) => /"level":"error"/.test(line)), `${instance.label} logged no job error`).toEqual([]);
      }
    } finally {
      await locker.end();
      await client.end();
    }
  });
});
