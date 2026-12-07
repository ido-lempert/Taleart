// The BUILT dashboard server (dist/apps/dashboard/server/server.mjs; the test target builds it first), run as the
// image runs it: it keeps an idle connection long enough for a proxy to reuse it, and SIGTERM still ends it at once.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { Agent, get as httpGet } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { HEADERS_TIMEOUT_MS, KEEP_ALIVE_TIMEOUT_MS } from './server-timeouts';

const SERVER = join(process.cwd(), 'dist/apps/dashboard/server/server.mjs');

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the dashboard server behind a proxy', () => {
  let child: ChildProcess | undefined;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });

  afterAll(() => {
    agent.destroy();
    child?.kill('SIGKILL');
  });

  it('keeps an idle connection past Node’s 5 seconds, and ends at once on SIGTERM with it open', async () => {
    expect(existsSync(SERVER), `${SERVER} is missing: nx run dashboard:build`).toBe(true);
    expect(HEADERS_TIMEOUT_MS).toBeGreaterThan(KEEP_ALIVE_TIMEOUT_MS);
    const port = await freePort();
    child = spawn(process.execPath, [SERVER], { env: { ...process.env, PORT: String(port), NG_ALLOWED_HOSTS: 'localhost' }, stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child?.once('exit', () => resolve()));
    const get = () =>
      new Promise<{ status: number; keepAlive: string; reused: boolean }>((resolve, reject) => {
        const request = httpGet({ host: '127.0.0.1', port, path: '/favicon.ico', headers: { host: 'localhost' }, agent }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0, keepAlive: String(res.headers['keep-alive']), reused: request.reusedSocket }));
        });
        request.on('error', reject);
      });
    const until = Date.now() + 15_000;
    let first: Awaited<ReturnType<typeof get>> | undefined;
    while (!first) {
      first = await get().catch(async (err) => {
        if (Date.now() > until) throw err;
        await pause(100);
        return undefined;
      });
    }
    expect(first.status).toBe(200);
    expect(first.keepAlive).toBe(`timeout=${KEEP_ALIVE_TIMEOUT_MS / 1000}`);
    // Node's default would have closed the connection by now (5 s and its 1 s margin).
    await pause(7000);
    // The client drops its own idle sockets by the server's hint, so a reused one was open all along.
    await expect(get()).resolves.toMatchObject({ status: 200, reused: true });
    const stopped = Date.now();
    child.kill('SIGTERM');
    await exited;
    expect(Date.now() - stopped).toBeLessThan(2000);
  }, 40_000);
});
