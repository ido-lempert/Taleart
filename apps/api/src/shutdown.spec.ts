import type { AddressInfo } from 'node:net';
import { Agent, createServer, get as httpGet } from 'node:http';
import express from 'express';
import { mcpRouter, MCP_PATH, type OpenApiLike } from './http/mcp.router';
import { HEADERS_TIMEOUT_MS, KEEP_ALIVE_TIMEOUT_MS, keepIdleConnectionsOpen } from './server-timeouts';
import { createShutdown } from './shutdown';
import type { Credential } from './http/credentials';

const DOC: OpenApiLike = { security: [{ session: [] }, { token: [] }], paths: {} };

/** An app that stands in for the caller check: a bearer header is a token credential. */
function app() {
  const web = express();
  web.use((req, res, next) => {
    res.locals['credential'] = (req.headers.authorization ?
      { kind: 'token', tokenId: 'tok', projects: { kind: 'all' } as never, readOnly: false }
    : { kind: 'session' }) as Credential;
    next();
  });
  const routes = mcpRouter(DOC, {});
  web.use(`/api/v1${MCP_PATH}`, routes);
  return { web, routes };
}

describe('shutdown with an open MCP stream', () => {
  it('ends the stream and exits 0 well inside the deadline', async () => {
    const { web, routes } = app();
    const server = createServer(web);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as AddressInfo).port;

    // A real SSE connection, kept open and never closed by the client.
    const stream = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      httpGet(
        { host: '127.0.0.1', port, path: `/api/v1${MCP_PATH}/sse`, headers: { Authorization: 'Bearer tat_testtoken0000000000000000000000000000' } },
        resolve,
      ).on('error', reject);
    });
    expect(stream.statusCode).toBe(200);
    const ended = new Promise<void>((resolve) => stream.once('end', () => resolve()));
    stream.resume();

    const exits: number[] = [];
    const messages: string[] = [];
    const exited = new Promise<void>((resolve) => {
      const shutdown = createShutdown({
        server,
        closeStreams: () => routes.closeStreams(),
        flush: async () => undefined,
        release: async () => undefined,
        log: (_level, msg) => void messages.push(msg),
        exit: (code) => {
          exits.push(code);
          resolve();
        },
        deadlineMs: 20_000,
      });
      void shutdown('SIGTERM');
    });
    const started = Date.now();
    await Promise.all([exited, ended]);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(exits).toEqual([0]);
    expect(messages.join('\n')).not.toContain('deadline');
    expect(server.listening).toBe(false);
  }, 15_000);

  it('destroys the socket of a stream whose client stopped reading, without waiting for the idle sweep', async () => {
    const { web, routes } = app();
    const server = createServer(web);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as AddressInfo).port;
    const stream = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      httpGet(
        { host: '127.0.0.1', port, path: `/api/v1${MCP_PATH}/sse`, headers: { Authorization: 'Bearer tat_testtoken0000000000000000000000000000' } },
        resolve,
      ).on('error', reject);
    });
    stream.pause(); // the client reads nothing more
    stream.on('error', () => undefined);
    const open = () => new Promise<number>((resolve) => server.getConnections((_err, count) => resolve(count)));
    expect(await open()).toBe(1);
    routes.closeStreams();
    const until = Date.now() + 3000;
    while ((await open()) > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    expect(await open()).toBe(0);
    stream.destroy();
    server.close();
  });

  it('exits 1 at the deadline when work does not finish', async () => {
    const web = express();
    web.get('/slow', () => undefined); // never answers
    const server = createServer(web);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as AddressInfo).port;
    const request = httpGet({ host: '127.0.0.1', port, path: '/slow' }, () => undefined);
    request.on('error', () => undefined);
    await new Promise((done) => setTimeout(done, 50));
    const exits: number[] = [];
    const exited = new Promise<void>((resolve) => {
      void createShutdown({
        server,
        closeStreams: () => undefined,
        flush: async () => undefined,
        release: async () => undefined,
        log: () => undefined,
        exit: (code) => {
          exits.push(code);
          resolve();
        },
        deadlineMs: 200,
      })('SIGTERM');
    });
    await exited;
    expect(exits).toEqual([1]);
    request.destroy();
    server.closeAllConnections();
  });
});

describe('keep-alive behind a proxy', () => {
  /** A server set up as main.ts sets it, and a client that keeps its connection, as a proxy does. */
  async function keptAlive() {
    const web = express();
    let release: () => void = () => undefined;
    web.get('/', (_req, res) => void res.send('ok'));
    web.get('/slow', (_req, res) => void (release = () => res.send('late')));
    const server = createServer(web);
    keepIdleConnectionsOpen(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as AddressInfo).port;
    const agent = new Agent({ keepAlive: true });
    const get = (path: string) =>
      new Promise<string>((resolve, reject) => {
        httpGet({ host: '127.0.0.1', port, path, agent }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve(body));
        }).on('error', reject);
      });
    const open = () => new Promise<number>((resolve) => server.getConnections((_err, count) => resolve(count)));
    const stop = () => {
      const exits: number[] = [];
      const exited = new Promise<number[]>((resolve) => {
        void createShutdown({
          server,
          closeStreams: () => undefined,
          flush: async () => undefined,
          release: async () => undefined,
          log: () => undefined,
          exit: (code) => {
            exits.push(code);
            resolve(exits);
          },
          deadlineMs: 20_000,
        })('SIGTERM');
      });
      return exited;
    };
    return { server, agent, get, open, stop, release: () => release() };
  }

  it('keeps an idle connection longer than a load balancer does, and headers longer still', () => {
    const server = createServer();
    keepIdleConnectionsOpen(server);
    expect(server.keepAliveTimeout).toBe(KEEP_ALIVE_TIMEOUT_MS);
    expect(server.headersTimeout).toBe(HEADERS_TIMEOUT_MS);
    expect(KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(125_000);
    expect(HEADERS_TIMEOUT_MS).toBeGreaterThan(KEEP_ALIVE_TIMEOUT_MS);
    expect(HEADERS_TIMEOUT_MS).toBeLessThan(server.requestTimeout);
  });

  it('exits 0 at once with an idle keep-alive connection open', async () => {
    const { agent, get, open, stop } = await keptAlive();
    await expect(get('/')).resolves.toBe('ok');
    expect(await open()).toBe(1);
    const started = Date.now();
    await expect(stop()).resolves.toEqual([0]);
    expect(Date.now() - started).toBeLessThan(2000);
    agent.destroy();
  }, 15_000);

  it('finishes a request in progress, then closes its connection rather than waiting out the keep-alive', async () => {
    const { server, agent, get, stop, release } = await keptAlive();
    const arrived = new Promise<void>((resolve) => server.once('request', () => resolve()));
    const answer = get('/slow');
    await arrived;
    const exited = stop();
    const started = Date.now();
    release();
    await expect(answer).resolves.toBe('late');
    await expect(exited).resolves.toEqual([0]);
    expect(Date.now() - started).toBeLessThan(2000);
    agent.destroy();
  }, 15_000);
});
