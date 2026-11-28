import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import express from 'express';
import type { PasskeyVerifier } from '@taleart/server-access';
import type { MediaStorage } from '@taleart/server-storage';
import type { Pool } from 'pg';
import { closeMcpStreams, createApp } from '../app';
import { errorHandler, notFoundHandler } from './errors';
import { createMetrics, metricsFromEnv } from './metrics';
import { requestContext, requestIdFrom, restoreRequestContext } from './request-context';

const TOKEN = 'metrics-token-for-tests-0123456789';

/** A pool that answers `SELECT 1` or fails, and reports fixed sizes for the gauges. */
function fakePool(up = true): Pool {
  return {
    query: async () => {
      if (!up) throw new Error('connection refused by the fake database');
      return { rows: [{ '?column?': 1 }] };
    },
    totalCount: 4,
    idleCount: 3,
    waitingCount: 1,
  } as unknown as Pool;
}

function fakeStorage(stat: () => Promise<unknown>): MediaStorage {
  return { stat } as unknown as MediaStorage;
}

const healthyStorage = () => fakeStorage(async () => null);

/** Captures the JSON lines written to stdout while `run` is going. */
async function captureLogs<T>(run: () => Promise<T>): Promise<{ result: T; lines: Array<Record<string, unknown>> }> {
  const lines: Array<Record<string, unknown>> = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    const text = String(args[0]);
    try {
      lines.push(JSON.parse(text) as Record<string, unknown>);
    } catch {
      /* not a JSON line */
    }
  };
  try {
    return { result: await run(), lines };
  } finally {
    console.log = original;
  }
}

async function serve(app: express.Express): Promise<{ server: Server; base: string }> {
  const server = createServer(app);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function buildApp(pool: Pool, storage: MediaStorage, metrics: { token: string } | null = null): express.Express {
  const auth = { verifier: {} as PasskeyVerifier };
  return createApp(pool, { has: () => false } as never, storage, auth, {}, {}, {}, { warn: () => undefined }, {}, { enabled: false }, { metrics });
}

describe('GET /api/v1/ready', () => {
  let current: Server | undefined;
  afterEach(() => void current?.close());
  const start = async (app: express.Express) => {
    const started = await serve(app);
    current = started.server;
    return started.base;
  };

  it('answers 200 when the database and storage answer, a missing key counting as healthy', async () => {
    const base = await start(buildApp(fakePool(), healthyStorage()));
    const response = await fetch(`${base}/api/v1/ready`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('answers 503 naming the database when it is down, while health stays 200', async () => {
    const base = await start(buildApp(fakePool(false), healthyStorage()));
    const { result, lines } = await captureLogs(() => fetch(`${base}/api/v1/ready`, { headers: { 'X-Request-Id': 'probe-1' } }));
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ status: 'unavailable', checks: { database: 'failed', storage: 'ok' } });
    expect((await fetch(`${base}/api/v1/health`)).status).toBe(200);
    // The reason is logged with the request id, never sent.
    const failure = lines.find((line) => String(line['msg']).includes('database failed'));
    expect(failure?.['requestId']).toBe('probe-1');
    expect(JSON.stringify(failure)).toContain('connection refused by the fake database');
  });

  it('answers 503 naming storage when stat throws', async () => {
    const base = await start(buildApp(fakePool(), fakeStorage(async () => Promise.reject(new Error('bucket unreachable')))));
    const response = await fetch(`${base}/api/v1/ready`);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual({ status: 'unavailable', checks: { database: 'ok', storage: 'failed' } });
    expect(JSON.stringify(body)).not.toContain('bucket unreachable');
  });
});

describe('request ids and the access log', () => {
  let current: Server | undefined;
  afterEach(() => void current?.close());

  it('accepts a well-formed id and replaces any other', () => {
    expect(requestIdFrom('abc-123')).toBe('abc-123');
    expect(requestIdFrom('a.b_c-9')).toBe('a.b_c-9');
    for (const bad of ['x'.repeat(129), 'has space', 'a\r\nb', '', undefined, ['a', 'b']]) {
      const id = requestIdFrom(bad as string);
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(requestIdFrom('x'.repeat(128))).toHaveLength(128);
  });

  it('keeps the id in the log lines of a request with a JSON body, after the body parser', async () => {
    const app = express();
    app.use(requestContext());
    app.use(express.json());
    app.use(restoreRequestContext);
    app.post('/api/v1/things', () => {
      throw new Error('handler failed after the body');
    });
    app.use(errorHandler);
    const { server, base } = await serve(app);
    current = server;
    const { lines } = await captureLogs(async () => {
      const response = await fetch(`${base}/api/v1/things`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'post-1' },
        body: JSON.stringify({ a: 1 }),
      });
      await response.text();
      await new Promise((done) => setTimeout(done, 20));
    });
    const mine = lines.filter((line) => line['msg'] === 'unhandled error' || line['msg'] === 'request');
    expect(mine).toHaveLength(2);
    for (const line of mine) expect(line['requestId']).toBe('post-1');
  });

  it('replaces a malformed id sent in the header and counts a trailing-slash probe as a probe', async () => {
    const app = buildApp(fakePool(), healthyStorage());
    const { server, base } = await serve(app);
    current = server;
    const { result: response, lines } = await captureLogs(async () => {
      const r = await fetch(`${base}/api/v1/ready/`, { headers: { 'X-Request-Id': 'has space' } });
      await r.text();
      await new Promise((done) => setTimeout(done, 20));
      return r;
    });
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines.filter((line) => line['msg'] === 'request')).toHaveLength(0);
  });

  it('gives createApp a close hook for the MCP streams, and none when MCP is off', () => {
    const auth = { verifier: {} as PasskeyVerifier };
    const on = createApp(fakePool(), { has: () => false } as never, healthyStorage(), auth, {}, {}, {}, { warn: () => undefined }, {}, { enabled: true });
    expect(typeof on.locals['closeMcpStreams']).toBe('function');
    expect(() => closeMcpStreams(on)).not.toThrow();
    const off = createApp(fakePool(), { has: () => false } as never, healthyStorage(), auth, {}, {}, {}, { warn: () => undefined }, {}, { enabled: false });
    expect(off.locals['closeMcpStreams']).toBeUndefined();
    expect(() => closeMcpStreams(off)).not.toThrow();
  });

  it('echoes the id, puts it in every line of the request and writes one access line with the route pattern', async () => {
    const app = express();
    const things = express.Router();
    things.get('/:id', (req, res) => res.json({ id: req.params['id'] }));
    things.get('/:id/boom', () => {
      throw new Error('handler failed');
    });
    app.use(requestContext());
    app.use('/api/v1/things', things);
    app.use(notFoundHandler);
    app.use(errorHandler);
    const { server, base } = await serve(app);
    current = server;

    const { result: echoed, lines } = await captureLogs(async () => {
      const response = await fetch(`${base}/api/v1/things/42?secret=1`, { headers: { 'X-Request-Id': 'abc-123', Authorization: 'Bearer tat_hidden' } });
      await response.text();
      await new Promise((done) => setTimeout(done, 20));
      return response;
    });
    expect(echoed.headers.get('x-request-id')).toBe('abc-123');
    const access = lines.filter((line) => line['msg'] === 'request');
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({ level: 'info', requestId: 'abc-123', method: 'GET', route: '/api/v1/things/:id', status: 200 });
    expect(typeof access[0]['durationMs']).toBe('number');
    expect(JSON.stringify(lines)).not.toContain('secret=1');
    expect(JSON.stringify(lines)).not.toContain('tat_hidden');

    // An error: the unhandled-error line and the 500 access line carry the same id.
    const failed = await captureLogs(async () => {
      const response = await fetch(`${base}/api/v1/things/7/boom`);
      await response.text();
      await new Promise((done) => setTimeout(done, 20));
      return response;
    });
    const id = failed.result.headers.get('x-request-id');
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const unhandled = failed.lines.find((line) => line['msg'] === 'unhandled error');
    expect(unhandled?.['requestId']).toBe(id);
    expect(failed.lines.find((line) => line['msg'] === 'request')).toMatchObject({ requestId: id, status: 500, route: '/api/v1/things/:id/boom' });

    // No route: `unmatched`.
    const missing = await captureLogs(async () => {
      await (await fetch(`${base}/nowhere`)).text();
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(missing.lines.find((line) => line['msg'] === 'request')).toMatchObject({ route: 'unmatched', status: 404 });
  });

  it('gives probes an id but no access line, and leaves a line outside a request without one', async () => {
    const base = await (async () => {
      const started = await serve(buildApp(fakePool(), healthyStorage()));
      current = started.server;
      return started.base;
    })();
    const { result, lines } = await captureLogs(async () => {
      const health = await fetch(`${base}/api/v1/health`);
      await (await fetch(`${base}/api/v1/ready`)).text();
      await new Promise((done) => setTimeout(done, 20));
      return health;
    });
    expect(result.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines.filter((line) => line['msg'] === 'request')).toEqual([]);
    const outside = await captureLogs(async () => {
      const { logLine } = await import('./request-context');
      logLine('info', 'plain');
    });
    expect(outside.lines).toEqual([{ level: 'info', msg: 'plain' }]);
  });
});

describe('/metrics (TALEART_METRICS)', () => {
  let current: Server | undefined;
  afterEach(() => void current?.close());
  const start = async (app: express.Express) => {
    const started = await serve(app);
    current = started.server;
    return started.base;
  };

  it('is off without the variable: the normal 404', async () => {
    const base = await start(buildApp(fakePool(), healthyStorage()));
    const response = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(404);
  });

  it('answers 401 without or with a wrong token and Prometheus text with the right one', async () => {
    const base = await start(buildApp(fakePool(), healthyStorage(), { token: TOKEN }));
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect((await fetch(`${base}/metrics`, { headers: { Authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await fetch(`${base}/metrics`, { headers: { Authorization: TOKEN } })).status).toBe(401);
    await (await fetch(`${base}/api/v1/health`)).text();
    await (await fetch(`${base}/missing`)).text();
    const { result: ok, lines } = await captureLogs(async () => {
      const response = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      return { status: response.status, type: response.headers.get('content-type'), text: await response.text() };
    });
    expect(ok.status).toBe(200);
    expect(ok.type).toContain('text/plain');
    expect(ok.text).toContain('taleart_http_requests_total{route="unmatched",method="GET",status="4xx"} 1');
    expect(ok.text).toContain('taleart_http_requests_total{route="/api/v1/health",method="GET",status="2xx"} 1');
    expect(ok.text).toContain('taleart_http_request_duration_seconds_bucket');
    expect(ok.text).toContain('taleart_db_pool_total 4');
    expect(ok.text).toContain('taleart_db_pool_idle 3');
    expect(ok.text).toContain('taleart_db_pool_waiting 1');
    expect(ok.text).toContain('process_cpu_user_seconds_total');
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
  });

  it('keeps one registry per app, so many apps can be built', () => {
    const a = createMetrics(fakePool(), { token: 'a' });
    const b = createMetrics(fakePool(), { token: 'b' });
    expect(a.registry).not.toBe(b.registry);
  });

  it('reads the variables: off by default, on needs the token, anything else is refused', () => {
    expect(metricsFromEnv({})).toBeNull();
    expect(metricsFromEnv({ TALEART_METRICS: 'off' })).toBeNull();
    expect(metricsFromEnv({ TALEART_METRICS: 'on', TALEART_METRICS_TOKEN: ' abc ' })).toEqual({ token: 'abc' });
    expect(() => metricsFromEnv({ TALEART_METRICS: 'on' })).toThrow('TALEART_METRICS_TOKEN');
    expect(() => metricsFromEnv({ TALEART_METRICS: 'on', TALEART_METRICS_TOKEN: '  ' })).toThrow('TALEART_METRICS_TOKEN');
    expect(() => metricsFromEnv({ TALEART_METRICS: 'yes' })).toThrow('TALEART_METRICS');
  });
});
