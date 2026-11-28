import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { get, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { PasskeyVerifier } from '@taleart/server-access';
import { LocalDiskStorage, type MediaStorage } from '@taleart/server-storage';
import type { FrameTypeRegistry } from '@taleart/server-zones';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import {
  gzipCache,
  hasKeptBuilds,
  installInfo,
  sdkBuilds,
  sdkBuildsFromEnv,
  sdkBuildsStoreFromEnv,
  SDK_BUILDS_S3_PREFIX,
  servedFile,
  type ServedFile,
  testPageCsp,
  toServedFile,
  webSdkFileFromEnv,
} from './sdk.router';

// These routes touch neither the database nor storage: the app gets stand-ins that fail if used.
const unused = new Proxy({}, { get: () => () => Promise.reject(new Error('not used')) });

describe('/sdk/v1: the Web SDK bundle and the test page (epic UX rework R13)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'taleart-sdk-'));
  const bundleFile = join(dir, 'index.js');
  const pagesDir = join(import.meta.dirname, '..', 'sdk-pages');
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    writeFileSync(bundleFile, 'export const sdk = "bundle";\n');
    server = createApp(
      unused as Pool,
      unused as FrameTypeRegistry,
      unused as MediaStorage,
      { verifier: unused as PasskeyVerifier },
      { publicApiUrl: 'https://media.example.com/' },
      undefined,
      { rateLimit: null },
      { bundleFile },
    ).listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves the bundle as a module script any origin can load, with an ETag', async () => {
    const res = await fetch(`${origin}/sdk/v1/taleart.js`, { headers: { Origin: 'https://shop.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await res.text()).toBe('export const sdk = "bundle";\n');
    const etag = res.headers.get('etag') ?? '';
    expect(etag).toMatch(/^"[\w-]+"$/);
    // node:http, since fetch adds Cache-Control: no-cache to a conditional request.
    const status = await new Promise<number | undefined>((resolve, reject) =>
      get(`${origin}/sdk/v1/taleart.js`, { headers: { 'If-None-Match': etag, 'Accept-Encoding': 'gzip' } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      }).on('error', reject),
    );
    expect(status).toBe(304);
  });

  describe('gzip (epic Tale Studio R15)', () => {
    const BODY = 'export const sdk = "bundle";\n';
    // node:http, since fetch always asks for gzip and decodes it.
    const raw = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
      new Promise<{ status: number | undefined; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
        (resolve, reject) =>
          request(`${origin}/sdk/v1/${path}`, { method, headers }, (r) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
          })
            .on('error', reject)
            .end(),
      );

    it('sends the bundle gzipped to a client that accepts gzip, and as is otherwise, with an ETag per encoding', async () => {
      const zipped = await raw('taleart.js', { 'Accept-Encoding': 'gzip, deflate, br' });
      expect(zipped.headers['content-encoding']).toBe('gzip');
      expect(zipped.headers['vary']).toMatch(/Accept-Encoding/);
      expect(gunzipSync(zipped.body).toString()).toBe(BODY);
      const plain = await raw('taleart.js');
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.headers['vary']).toMatch(/Accept-Encoding/);
      expect(plain.body.toString()).toBe(BODY);
      expect(zipped.headers['etag']).not.toBe(plain.headers['etag']);
      expect((await raw('taleart.js', { 'Accept-Encoding': 'identity' })).headers['content-encoding']).toBeUndefined();
    });

    it('honours gzip;q=0 and *', async () => {
      const refused = await raw('taleart.js', { 'Accept-Encoding': 'gzip;q=0, identity' });
      expect(refused.headers['content-encoding']).toBeUndefined();
      expect(refused.body.toString()).toBe(BODY);
      const any = await raw('taleart.js', { 'Accept-Encoding': '*' });
      expect(any.headers['content-encoding']).toBe('gzip');
      expect(gunzipSync(any.body).toString()).toBe(BODY);
    });

    it('answers HEAD with the gzipped length and no body', async () => {
      const get = await raw('taleart.js', { 'Accept-Encoding': 'gzip' });
      const head = await raw('taleart.js', { 'Accept-Encoding': 'gzip' }, 'HEAD');
      expect(head.status).toBe(200);
      expect(head.headers['content-encoding']).toBe('gzip');
      expect(head.headers['content-length']).toBe(String(get.body.length));
      expect(head.body.length).toBe(0);
    });

    it('sends the pinned bundle gzipped too, immutable', async () => {
      const pinned = new URL(installInfo('http://x', await servedFile(bundleFile)()).sdkPinnedUrl ?? '').pathname;
      const res = await raw(pinned.slice('/sdk/v1/'.length), { 'Accept-Encoding': 'gzip' });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe('gzip');
      expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(gunzipSync(res.body).toString()).toBe(BODY);
    });

    it('answers 304 without Content-Encoding to its own encoding validator, and 200 to the other one', async () => {
      const zipped = await raw('taleart.js', { 'Accept-Encoding': 'gzip' });
      const plain = await raw('taleart.js');
      const zipEtag = String(zipped.headers['etag']);
      const plainEtag = String(plain.headers['etag']);
      const fresh = await raw('taleart.js', { 'Accept-Encoding': 'gzip', 'If-None-Match': zipEtag });
      expect(fresh.status).toBe(304);
      expect(fresh.headers['content-encoding']).toBeUndefined();
      expect(fresh.body.length).toBe(0);
      expect((await raw('taleart.js', { 'If-None-Match': plainEtag })).status).toBe(304);
      // The other encoding's validator does not match: the full body.
      const crossed = await raw('taleart.js', { 'Accept-Encoding': 'gzip', 'If-None-Match': plainEtag });
      expect(crossed.status).toBe(200);
      expect(gunzipSync(crossed.body).toString()).toBe(BODY);
      const back = await raw('taleart.js', { 'If-None-Match': zipEtag });
      expect(back.status).toBe(200);
      expect(back.body.toString()).toBe(BODY);
    });

    it('leaves the test page and its files uncompressed, with their CSP', async () => {
      for (const path of ['test-page', 'test-page.js', 'test-page.css']) {
        const res = await raw(path, { 'Accept-Encoding': 'gzip' });
        expect(res.status, path).toBe(200);
        expect(res.headers['content-encoding'], path).toBeUndefined();
        expect(res.headers['content-security-policy'], path).toContain("default-src 'none'");
      }
    });

    it('gzips a rebuilt bundle again (size or modification time changed)', async () => {
      const before = await raw('taleart.js', { 'Accept-Encoding': 'gzip' });
      writeFileSync(bundleFile, 'export const sdk = "rebuilt for gzip";\n');
      try {
        const after = await raw('taleart.js', { 'Accept-Encoding': 'gzip' });
        expect(gunzipSync(after.body).toString()).toBe('export const sdk = "rebuilt for gzip";\n');
        expect(after.headers['etag']).not.toBe(before.headers['etag']);
      } finally {
        writeFileSync(bundleFile, BODY);
      }
    });
  });

  it('answers 404 when the bundle was not built', async () => {
    const app = createApp(
      unused as Pool,
      unused as FrameTypeRegistry,
      unused as MediaStorage,
      { verifier: unused as PasskeyVerifier },
      {},
      undefined,
      { rateLimit: null },
      { bundleFile: join(dir, 'missing.js') },
    ).listen(0);
    await new Promise<void>((resolve) => app.once('listening', () => resolve()));
    try {
      const res = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/sdk/v1/taleart.js`);
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => app.close(() => resolve()));
    }
  });

  it('serves the test page with a strict CSP, noindex and no referrer', async () => {
    const res = await fetch(`${origin}/sdk/v1/test-page?zone=home-top`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "connect-src 'self' https://media.example.com; img-src 'self' https://media.example.com data: blob:; " +
        "media-src 'self' https://media.example.com blob:; font-src 'self' https://media.example.com data:; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(html).toContain('<script type="module" src="taleart.js"></script>');
    // No inline script: the CSP allows scripts from this origin only.
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  it('reflects nothing of the request into the page', async () => {
    const plain = await (await fetch(`${origin}/sdk/v1/test-page`)).text();
    const probe = '"><script>alert(1)</script>';
    const res = await fetch(`${origin}/sdk/v1/test-page?zone=${encodeURIComponent(probe)}&zoneKey=${encodeURIComponent(probe)}#zoneKey=${encodeURIComponent(probe)}`);
    expect(await res.text()).toBe(plain);
    expect(plain).toBe(readFileSync(join(pagesDir, 'test-page.html'), 'utf8'));
  });

  it('serves the page script and style with the same headers', async () => {
    for (const [path, type] of [
      ['test-page.js', 'text/javascript; charset=utf-8'],
      ['test-page.css', 'text/css; charset=utf-8'],
    ]) {
      const res = await fetch(`${origin}/sdk/v1/${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    }
  });

  it('answers HEAD with the headers and no body', async () => {
    for (const path of ['taleart.js', 'test-page']) {
      const res = await fetch(`${origin}/sdk/v1/${path}`, { method: 'HEAD' });
      expect(res.status, path).toBe(200);
      expect(await res.text()).toBe('');
    }
    const page = await fetch(`${origin}/sdk/v1/test-page`, { method: 'HEAD' });
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('sends /sdk/v1/test-page/ to the page without the slash, keeping the query', async () => {
    const res = await fetch(`${origin}/sdk/v1/test-page/?zone=home-top`, { redirect: 'manual' });
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('../test-page?zone=home-top');
    expect(new URL(res.headers.get('location') ?? '', `${origin}/sdk/v1/test-page/`).pathname).toBe('/sdk/v1/test-page');
    expect((await fetch(`${origin}/sdk/v1/nope/`, { redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${origin}/sdk/v1/taleart.js/`, { redirect: 'manual' })).status).toBe(404);
  });

  it('serves the bundle pinned to its content for a year, and only the current one', async () => {
    const info = installInfo('http://x', await servedFile(bundleFile)());
    const pinned = new URL(info.sdkPinnedUrl ?? '').pathname;
    expect(pinned).toMatch(/^\/sdk\/v1\/taleart\.[\w-]{16}\.js$/);
    const res = await fetch(`${origin}${pinned}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const body = Buffer.from(await res.arrayBuffer());
    expect(info.sdkIntegrity).toBe(`sha384-${createHash('sha384').update(body).digest('base64')}`);
    expect((await fetch(`${origin}/sdk/v1/taleart.AAAAAAAAAAAAAAAA.js`)).status).toBe(404);
  });

  it('serves a rebuilt bundle at once (size or modification time changed), without a restart', async () => {
    const before = await (await fetch(`${origin}/sdk/v1/taleart.js`)).text();
    writeFileSync(bundleFile, 'export const sdk = "rebuilt, longer";\n');
    const after = await (await fetch(`${origin}/sdk/v1/taleart.js`)).text();
    expect(after).not.toBe(before);
    expect(after).toBe('export const sdk = "rebuilt, longer";\n');
    writeFileSync(bundleFile, before);
  });

  it('serves nothing else under /sdk/v1', async () => {
    for (const path of ['test-page.html', '..%2Fapp.ts', 'index.js', 'constructor', '__proto__', 'hasOwnProperty', 'test-page.d.ts']) {
      const res = await fetch(`${origin}/sdk/v1/${path}`);
      expect(res.status, path).toBe(404);
    }
  });
});

describe('pinned URLs of earlier builds (story 8.21)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'taleart-sdk-builds-'));
  const bundleFile = join(dir, 'taleart.js');
  const buildsDir = join(dir, 'builds');
  const servers: Server[] = [];
  const warnings: string[] = [];

  // An API like a restarted one: its own memory, the same bundle file and builds folder.
  async function start(options: { kept?: number; folder?: string | null; stableMs?: number } = {}): Promise<string> {
    const server = createApp(
      unused as Pool,
      unused as FrameTypeRegistry,
      unused as MediaStorage,
      { verifier: unused as PasskeyVerifier },
      { publicApiUrl: 'https://api.example.com' },
      undefined,
      { rateLimit: null },
      {
        bundleFile,
        builds: options.folder === null ? null : new LocalDiskStorage(options.folder ?? buildsDir),
        buildsKept: options.kept ?? 3,
        warn: (msg) => warnings.push(msg),
        stableMs: options.stableMs ?? 0,
      },
    ).listen(0);
    servers.push(server);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  type Build = ServedFile & { path: string; name: string };
  // A new build of the SDK: the bundle file replaced, and what its pinned URL and integrity are.
  const build = (text: string): Build => {
    const body = Buffer.from(`export const build = ${JSON.stringify(text)};\n`);
    writeFileSync(bundleFile, body);
    const file = toServedFile(body);
    return { ...file, path: `/sdk/v1/taleart.${file.hash}.js`, name: `taleart.${file.hash}.js` };
  };
  const status = async (url: string) => (await fetch(url)).status;
  const kept = () => (existsSync(buildsDir) ? readdirSync(buildsDir).filter((name) => !name.startsWith('.')).sort() : []);
  // The API serves the current build; keeping it runs beside the request, so wait for it.
  async function serve(origin: string, x: Build): Promise<void> {
    expect(await (await fetch(`${origin}/sdk/v1/taleart.js`)).text()).toBe(x.body.toString());
    await expect.poll(kept).toContain(x.name);
  }
  // node:http, since fetch always asks for gzip and decodes it.
  const raw = (url: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number | undefined; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
      (resolve, reject) =>
        get(url, { headers }, (r) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject),
    );

  beforeEach(() => {
    rmSync(buildsDir, { recursive: true, force: true });
    warnings.length = 0;
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps serving the build a page pinned after a rebuild, with its own bytes, immutable', async () => {
    const a = build('a');
    const origin = await start();
    await serve(origin, a);
    const b = build('b, longer');
    await serve(origin, b);

    const res = await fetch(`${origin}${a.path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(a.body)).toBe(true);
    // The integrity the Install tab gave for build a still holds.
    expect(`sha384-${createHash('sha384').update(body).digest('base64')}`).toBe(a.integrity);
    expect(await status(`${origin}${b.path}`)).toBe(200);
    expect(kept()).toEqual([a.name, b.name].sort());
  });

  it('sends a kept build gzipped, with an ETag per encoding, and 304 to its validator', async () => {
    const a = build('a');
    const origin = await start();
    await serve(origin, a);
    await serve(origin, build('b, longer'));
    const zipped = await raw(`${origin}${a.path}`, { 'Accept-Encoding': 'gzip' });
    expect(zipped.headers['content-encoding']).toBe('gzip');
    expect(zipped.headers['vary']).toMatch(/Accept-Encoding/);
    expect(gunzipSync(zipped.body).equals(a.body)).toBe(true);
    const plain = await raw(`${origin}${a.path}`);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.equals(a.body)).toBe(true);
    expect(plain.headers['etag']).toBe(a.etag);
    expect(zipped.headers['etag']).toBe(`${a.etag.slice(0, -1)}-gz"`);
    const fresh = await raw(`${origin}${a.path}`, { 'Accept-Encoding': 'gzip', 'If-None-Match': String(zipped.headers['etag']) });
    expect(fresh.status).toBe(304);
    expect(fresh.body.length).toBe(0);
  });

  it('keeps it across a restart with a changed SDK', async () => {
    const a = build('a');
    await start();
    // The API reads the bundle at start: build a is kept though no page asked for it.
    await expect.poll(kept).toEqual([a.name]);
    const b = build('b, longer');
    const restarted = await start();
    const res = await fetch(`${restarted}${a.path}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(a.body)).toBe(true);
    expect(await (await fetch(`${restarted}/sdk/v1/taleart.js`)).text()).toBe(b.body.toString());
    expect(await status(`${restarted}${b.path}`)).toBe(200);
  });

  it('keeps only the last N builds, the current one included; an evicted hash answers 404, not to be cached', async () => {
    const origin = await start({ kept: 3 });
    const builds = [];
    for (const text of ['a', 'bb', 'ccc', 'dddd']) {
      builds.push(build(text));
      await serve(origin, builds[builds.length - 1]);
    }
    const [a, b, c, d] = builds;
    await expect.poll(kept).toEqual([b, c, d].map((x) => x.name).sort());
    const gone = await fetch(`${origin}${a.path}`);
    expect(gone.status).toBe(404);
    expect(gone.headers.get('cache-control')).toBe('no-store');
    for (const x of [b, c, d]) expect(await status(`${origin}${x.path}`), x.hash).toBe(200);
  });

  it('counts a build served again as the newest (a redeploy of an older build)', async () => {
    const origin = await start({ kept: 3 });
    const a = build('a');
    await serve(origin, a);
    const b = build('bb');
    await serve(origin, b);
    const mtimeOfA = statSync(join(buildsDir, a.name)).mtimeMs;
    build('a');
    await fetch(`${origin}/sdk/v1/taleart.js`);
    await expect.poll(() => statSync(join(buildsDir, a.name)).mtimeMs).toBeGreaterThan(mtimeOfA);
    const c = build('ccc');
    await serve(origin, c);
    const d = build('dddd');
    await serve(origin, d);
    await expect.poll(kept).toEqual([a, c, d].map((x) => x.name).sort());
    expect(await status(`${origin}${b.path}`)).toBe(404);
    for (const x of [a, c, d]) expect(await status(`${origin}${x.path}`), x.hash).toBe(200);
  });

  it('answers 404 to a hash it never served, and to a kept file whose bytes are not that build', async () => {
    const a = build('a');
    const origin = await start();
    await serve(origin, a);
    const b = build('bb');
    await serve(origin, b);
    const unknown = await fetch(`${origin}/sdk/v1/taleart.AAAAAAAAAAAAAAAA.js`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('cache-control')).toBe('no-store');
    expect(unknown.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    writeFileSync(join(buildsDir, a.name), 'export const build = "tampered";\n');
    expect(await status(`${origin}${a.path}`)).toBe(404);
    // A file that is not a build is never served, whatever its name.
    writeFileSync(join(buildsDir, 'notes.js'), 'x');
    expect(await status(`${origin}/sdk/v1/notes.js`)).toBe(404);
    expect(await status(`${origin}${b.path}`)).toBe(200);
  });

  it('serves no other name: encoded paths, traversal, 15 or 17 characters, a trailing slash', async () => {
    const a = build('a');
    const origin = await start();
    await serve(origin, a);
    const hash = a.hash;
    for (const path of [
      `taleart.${hash.slice(0, 15)}.js`,
      `taleart.${hash}A.js`,
      `taleart.${hash}.js/`,
      `taleart.${hash}.js%00`,
      `taleart.${hash}.js%2F`,
      `taleart.${hash}.mjs`,
      `TALEART.${hash}.js`,
      `..%2Fbuilds%2F${a.name}`,
      `%2E%2E%2F%2E%2E%2Fbuilds%2F${a.name}`,
      `taleart.%2E%2E%2F%2E%2E%2Fxxxxxx.js`,
      `taleart.${'.'.repeat(16)}.js`,
      `taleart.${'%2F'.repeat(16)}.js`,
      `builds/${a.name}`,
    ]) {
      expect(await status(`${origin}/sdk/v1/${path}`), path).toBe(404);
    }
  });

  it('serves a symlinked build only when the file it points to holds that build', async () => {
    const a = build('a');
    const origin = await start();
    await serve(origin, a);
    const outside = join(dir, 'outside.js');
    writeFileSync(outside, 'export const secret = 1;\n');
    // A link named after a build that points at other bytes: 404.
    const fake = toServedFile(Buffer.from('export const build = "never served";\n'));
    symlinkSync(outside, join(buildsDir, `taleart.${fake.hash}.js`));
    expect(await status(`${origin}/sdk/v1/taleart.${fake.hash}.js`)).toBe(404);
    // A link to the very bytes of a build: they are that build, integrity and all.
    const copy = toServedFile(readFileSync(outside));
    symlinkSync(outside, join(buildsDir, `taleart.${copy.hash}.js`));
    expect(await status(`${origin}/sdk/v1/taleart.${copy.hash}.js`)).toBe(200);
  });

  it('keeps only the current build without a folder, and still serves it when the folder cannot be written', async () => {
    const a = build('a');
    const none = await start({ folder: null });
    await fetch(`${none}/sdk/v1/taleart.js`);
    const b = build('bb');
    expect(await status(`${none}${b.path}`)).toBe(200);
    expect(await status(`${none}${a.path}`)).toBe(404);

    // A file where the folder should be: nothing is kept, a warning says so, the SDK is served.
    writeFileSync(join(dir, 'not-a-folder'), '');
    const broken = await start({ folder: join(dir, 'not-a-folder') });
    expect(await status(`${broken}/sdk/v1/taleart.js`)).toBe(200);
    expect(await status(`${broken}${b.path}`)).toBe(200);
    await expect.poll(() => warnings.some((w) => w.includes(`build ${b.hash} was not kept`))).toBe(true);
  });

  it('keeps a build only once its file has held still, then by itself', async () => {
    const origin = await start({ stableMs: 400 });
    const a = build('a, just written');
    await fetch(`${origin}/sdk/v1/taleart.js`);
    // Served at once, but not kept yet: it may still be being written.
    expect(await status(`${origin}${a.path}`)).toBe(200);
    expect(kept()).not.toContain(a.name);
    await expect.poll(kept, { timeout: 3000 }).toContain(a.name);
  });

  it('removes temporary files left by a stopped writer, but not one being written', async () => {
    mkdirSync(buildsDir, { recursive: true });
    const stale = join(buildsDir, '.taleart.AAAAAAAAAAAAAAAA.1.dead.tmp');
    const fresh = join(buildsDir, '.taleart.BBBBBBBBBBBBBBBB.2.live.tmp');
    writeFileSync(stale, 'half');
    writeFileSync(fresh, 'half');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(stale, old, old);
    await sdkBuilds(new LocalDiskStorage(buildsDir), 2).record(toServedFile(Buffer.from('x')));
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('writes each build whole, so another API sharing the folder never reads half of one', async () => {
    const builds = sdkBuilds(new LocalDiskStorage(buildsDir), 2);
    const a = toServedFile(Buffer.from('a'.repeat(100_000)));
    const b = toServedFile(Buffer.from('b'.repeat(100_000)));
    await Promise.all([builds.record(a), builds.record(b), builds.record(a)]);
    // No temporary files are left, and the last recorded is the newest.
    expect(readdirSync(buildsDir).sort()).toEqual([`taleart.${a.hash}.js`, `taleart.${b.hash}.js`].sort());
    expect((await builds.read(a.hash))?.body.equals(a.body)).toBe(true);
    expect(await builds.read('../../etc/passwd')).toBeNull();
    expect(await builds.read('AAAAAAAAAAAAAAAA')).toBeNull();
  });

  it('keeps builds under a key prefix, as an object store with a shared bucket would', async () => {
    const builds = sdkBuilds(new LocalDiskStorage(buildsDir), 2, undefined, 'sdk-builds/');
    const a = toServedFile(Buffer.from('prefixed a'));
    await builds.record(a);
    expect(readdirSync(join(buildsDir, 'sdk-builds'))).toEqual([`taleart.${a.hash}.js`]);
    expect((await builds.read(a.hash))?.body.equals(a.body)).toBe(true);
  });

  it('lets two API processes record and prune at once, each keeping its own build', async () => {
    mkdirSync(buildsDir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    for (const text of ['old 1', 'old 22', 'old 333']) {
      const file = toServedFile(Buffer.from(text));
      writeFileSync(join(buildsDir, `taleart.${file.hash}.js`), file.body);
      utimesSync(join(buildsDir, `taleart.${file.hash}.js`), old, old);
    }
    const said: string[] = [];
    const first = sdkBuilds(new LocalDiskStorage(buildsDir), 2, (msg) => said.push(msg));
    const second = sdkBuilds(new LocalDiskStorage(buildsDir), 2, (msg) => said.push(msg));
    const x = toServedFile(Buffer.from('build x'));
    const y = toServedFile(Buffer.from('build yy'));
    await Promise.all([first.record(x), second.record(y), first.record(x), second.record(y)]);
    expect(said).toEqual([]);
    const names = readdirSync(buildsDir);
    expect(names).toContain(`taleart.${x.hash}.js`);
    expect(names).toContain(`taleart.${y.hash}.js`);
    expect(names.length).toBeLessThanOrEqual(3);
    expect((await second.read(x.hash))?.body.equals(x.body)).toBe(true);
  });

  it('keeps at most `keep` readers, and none for a hash that reads as gone', async () => {
    const builds = sdkBuilds(new LocalDiskStorage(buildsDir), 2);
    const files = ['p', 'qq', 'rrr'].map((t) => toServedFile(Buffer.from(t)));
    for (const file of files) await builds.record(file);
    // Only the last two are kept; the first reads as gone.
    expect(await builds.read(files[0].hash)).toBeNull();
    expect((await builds.read(files[1].hash))?.hash).toBe(files[1].hash);
    expect((await builds.read(files[2].hash))?.hash).toBe(files[2].hash);
    for (let i = 0; i < 50; i++) expect(await builds.read(`${String(i).padStart(2, '0')}AAAAAAAAAAAAAA`)).toBeNull();
    // Reading still works after the misses (readers were not left behind for them).
    expect((await builds.read(files[1].hash))?.hash).toBe(files[1].hash);
  });
});

describe('chunks of the bundle (AD-16): served by name, and kept with the build that imports them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'taleart-sdk-chunks-'));
  const bundleFile = join(dir, 'taleart.js');
  const buildsDir = join(dir, 'builds');
  const servers: Server[] = [];

  async function start(kept = 2): Promise<string> {
    const server = createApp(
      unused as Pool,
      unused as FrameTypeRegistry,
      unused as MediaStorage,
      { verifier: unused as PasskeyVerifier },
      { publicApiUrl: 'https://api.example.com' },
      undefined,
      { rateLimit: null },
      { bundleFile, builds: new LocalDiskStorage(buildsDir), buildsKept: kept, warn: () => undefined, stableMs: 0 },
    ).listen(0);
    servers.push(server);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  // A build of the SDK: its entry imports its viewer chunk, which lies beside it in the bundle's folder.
  // Returns the entry's pinned path and the chunk's name.
  function build(tag: string): { pinned: string; chunk: string; hash: string } {
    const chunk = `viewer-${tag.repeat(8).slice(0, 8)}.js`;
    const entry = Buffer.from(
      `import { v } from "./${chunk}";\nexport const build = ${JSON.stringify(tag)};\nexport { v };\n`,
    );
    writeFileSync(bundleFile, entry);
    writeFileSync(join(dir, chunk), `export const v = ${JSON.stringify(`viewer ${tag}`)};\n`);
    const file = toServedFile(entry);
    return { pinned: `/sdk/v1/taleart.${file.hash}.js`, chunk, hash: file.hash };
  }
  const kept = () => (existsSync(buildsDir) ? readdirSync(buildsDir).sort() : []);
  const status = async (url: string) => (await fetch(url)).status;

  beforeEach(() => {
    rmSync(buildsDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves the chunk of the current build by its name, immutable, and nothing that is not a chunk', async () => {
    const a = build('a');
    const origin = await start();
    expect(await (await fetch(`${origin}/sdk/v1/taleart.js`)).text()).toContain('./viewer-aaaaaaaa.js');
    const res = await fetch(`${origin}/sdk/v1/${a.chunk}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(await res.text()).toContain('viewer a');
    for (const path of [
      'viewer-missing.js',
      'index.js',
      'Viewer-aaaaaaaa.js',
      '..-x.js',
      'viewer-aaaaaaaa.js.map',
      'viewer-%2E%2E.js',
    ]) {
      expect(await status(`${origin}/sdk/v1/${path}`), path).toBe(404);
    }
  });

  it('keeps each build with its chunks, serves an old pinned build its own chunk, and drops both when the build is evicted', async () => {
    const a = build('a');
    const origin = await start(2);
    expect(await (await fetch(`${origin}/sdk/v1/taleart.js`)).text()).toContain('viewer-aaaaaaaa');
    await expect.poll(kept).toContain(`taleart.${a.hash}.js`);
    expect(kept()).toContain(`taleart.${a.hash}.${a.chunk}`);

    // The chunk leaves the bundle's folder (as a deploy replaces it): the kept build still has it.
    rmSync(join(dir, a.chunk));
    expect(await status(`${origin}/sdk/v1/${a.chunk}`)).toBe(200);

    const b = build('b');
    expect(await (await fetch(`${origin}/sdk/v1/taleart.js`)).text()).toContain('viewer-bbbbbbbb');
    await expect.poll(kept).toContain(`taleart.${b.hash}.js`);
    expect(await status(`${origin}${a.pinned}`)).toBe(200);
    expect(await status(`${origin}/sdk/v1/${a.chunk}`)).toBe(200);
    rmSync(join(dir, b.chunk));

    const c = build('c');
    expect(await (await fetch(`${origin}/sdk/v1/taleart.js`)).text()).toContain('viewer-cccccccc');
    await expect.poll(kept).toContain(`taleart.${c.hash}.${c.chunk}`);
    // A (the oldest) is evicted with its chunk; B stays, with its chunk.
    await expect.poll(() => kept().some((name) => name === `taleart.${a.hash}.js`)).toBe(false);
    expect(kept()).not.toContain(`taleart.${a.hash}.${a.chunk}`);
    expect(kept()).toContain(`taleart.${b.hash}.${b.chunk}`);
    expect(await status(`${origin}/sdk/v1/${a.chunk}`)).toBe(404);
    expect(await status(`${origin}/sdk/v1/${b.chunk}`)).toBe(200);
  });
});

describe('servedFile while the file is being written', () => {
  const body = Buffer.from('export const whole = true;\n');
  const file = '/sdk/taleart.js';

  it('does not serve a short read (the file was truncated or still growing), and serves the whole one next', async () => {
    let calls = 0;
    const fs = {
      stat: async () => ({ mtimeMs: 1, size: body.length }),
      // The first reads come back short, as from a file being written in place.
      readFile: async () => (++calls < 4 ? body.subarray(0, 5) : body),
    };
    const read = servedFile(file, fs);
    expect(await read()).toBeNull();
    expect((await read())?.body.equals(body)).toBe(true);
  });

  it('reads again when the size or modification time changed during the read, and keeps the last whole read', async () => {
    let mtimeMs = 1;
    let content = body;
    const fs = {
      stat: async () => ({ mtimeMs, size: content.length }),
      readFile: async () => content,
    };
    const read = servedFile(file, fs);
    const first = await read();
    expect(first?.body.equals(body)).toBe(true);
    // A rewrite in progress: every read sees the time move on.
    const next = Buffer.from('export const whole = "rewritten";\n');
    mtimeMs = 2;
    fs.readFile = async () => {
      mtimeMs += 1;
      content = next;
      return next;
    };
    expect(await read()).toBe(first);
    // It holds still: the new bytes are read.
    fs.readFile = async () => content;
    expect((await read())?.body.equals(next)).toBe(true);
  });
});

describe('sdkBuildsFromEnv', () => {
  it('keeps five builds in .data/sdk-builds by default (unset or empty), or only the current one when off', () => {
    expect(sdkBuildsFromEnv({}, (p) => `/repo/${p}`)).toEqual({ buildsDir: '/repo/.data/sdk-builds', buildsKept: 5 });
    expect(sdkBuildsFromEnv({ SDK_BUILDS_DIR: '' }, (p) => `/repo/${p}`)).toEqual({ buildsDir: '/repo/.data/sdk-builds', buildsKept: 5 });
    expect(sdkBuildsFromEnv({ SDK_BUILDS_DIR: '/var/sdk', SDK_BUILDS_KEPT: '12' }, (p) => p)).toEqual({
      buildsDir: '/var/sdk',
      buildsKept: 12,
    });
    for (const off of ['off', 'OFF', 'Off', 'false', 'FALSE', 'none', 'no', '0', ' off ']) {
      expect(sdkBuildsFromEnv({ SDK_BUILDS_DIR: off, SDK_BUILDS_KEPT: 'ignored' }, (p) => p), off).toEqual({
        buildsDir: null,
        buildsKept: 1,
      });
    }
  });

  it('refuses a number of builds that is not a whole number from 2 to 100 with a folder', () => {
    for (const bad of ['0', '1', '-1', '1.5', 'five', '101', ' 3']) {
      expect(() => sdkBuildsFromEnv({ SDK_BUILDS_KEPT: bad }, (p) => p), bad).toThrow('SDK_BUILDS_KEPT must be a whole number from 2 to 100');
    }
    expect(sdkBuildsFromEnv({ SDK_BUILDS_KEPT: '2' }, (p) => p).buildsKept).toBe(2);
    expect(sdkBuildsFromEnv({ SDK_BUILDS_KEPT: '100' }, (p) => p).buildsKept).toBe(100);
  });

  it('tells whether a folder holds a kept build (the production start warning)', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'taleart-sdk-kept-'));
    try {
      expect(await hasKeptBuilds(new LocalDiskStorage(join(folder, 'missing')))).toBe(false);
      writeFileSync(join(folder, 'notes.txt'), '');
      expect(await hasKeptBuilds(new LocalDiskStorage(folder))).toBe(false);
      writeFileSync(join(folder, 'taleart.AAAAAAAAAAAAAAAA.js'), '');
      expect(await hasKeptBuilds(new LocalDiskStorage(folder))).toBe(true);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('gzipCache', () => {
  it('compresses a file once, sharing the one in flight, and a rebuilt file again', async () => {
    const zip = gzipCache();
    const file = { body: Buffer.from('a'.repeat(1000)), etag: '"a"', hash: 'a', integrity: 'a' };
    const first = zip(file);
    expect(zip(file)).toBe(first);
    expect(gunzipSync(await first).toString()).toBe('a'.repeat(1000));
    const rebuilt = { ...file, body: Buffer.from('b') };
    expect(zip(rebuilt)).not.toBe(first);
    expect(gunzipSync(await zip(rebuilt)).toString()).toBe('b');
  });
});

describe('the install URLs and the test page CSP', () => {
  it('builds the URLs from the public API URL, without its trailing slash', () => {
    expect(installInfo('https://api.example.com/', null)).toEqual({
      apiUrl: 'https://api.example.com',
      sdkUrl: 'https://api.example.com/sdk/v1/taleart.js',
      sdkPinnedUrl: null,
      sdkIntegrity: null,
      sdkBuildsKept: 1,
      testPageUrl: 'https://api.example.com/sdk/v1/test-page',
    });
    expect(installInfo('https://api.example.com', null, 7).sdkBuildsKept).toBe(7);
    const bundle = { body: Buffer.from(''), etag: '"x"', hash: 'abcdefghijklmnop', integrity: 'sha384-x' };
    expect(installInfo('https://api.example.com', bundle)).toMatchObject({
      sdkPinnedUrl: 'https://api.example.com/sdk/v1/taleart.abcdefghijklmnop.js',
      sdkIntegrity: 'sha384-x',
    });
  });

  it('refuses a WEB_SDK_FILE that is not a .js file, and resolves one that is', () => {
    expect(webSdkFileFromEnv(undefined, (p) => p)).toBeUndefined();
    expect(webSdkFileFromEnv('', (p) => p)).toBeUndefined();
    expect(webSdkFileFromEnv('dist/libs/web-sdk/index.js', (p) => `/repo/${p}`)).toBe('/repo/dist/libs/web-sdk/index.js');
    expect(() => webSdkFileFromEnv('/etc/passwd', (p) => p)).toThrow('WEB_SDK_FILE must name a .js file');
    expect(() => webSdkFileFromEnv('index.js.map', (p) => p)).toThrow('WEB_SDK_FILE must name a .js file');
  });

  it("adds only an http(s) public API origin to the CSP's media sources", () => {
    expect(testPageCsp('http://localhost:3333')).toContain("img-src 'self' http://localhost:3333 data: blob:");
    expect(testPageCsp('https://api.example.com/base/path')).toContain("connect-src 'self' https://api.example.com;");
    expect(testPageCsp('not a url')).toContain("connect-src 'self';");
    expect(testPageCsp("javascript:alert('x')")).toContain("connect-src 'self';");
  });
});

describe('builds on a shared store under sdk-builds/ (the S3 layout, story: SDK builds on the storage port)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'taleart-sdk-shared-'));
  const P = SDK_BUILDS_S3_PREFIX;
  let store: LocalDiskStorage;
  let said: string[];
  const instance = (keep = 2) => sdkBuilds(store, keep, (msg) => said.push(msg), P);
  const names = () => readdirSync(join(dir, 'sdk-builds')).sort();

  beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    store = new LocalDiskStorage(dir);
    said = [];
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('lets two instances over one store each read the build the other recorded', async () => {
    const a = instance();
    const b = instance();
    const x = toServedFile(Buffer.from('build x'));
    const y = toServedFile(Buffer.from('build yy'));
    await a.record(x);
    await b.record(y);
    for (const side of [a, b]) {
      expect((await side.read(x.hash))?.body.equals(x.body)).toBe(true);
      expect((await side.read(y.hash))?.body.equals(y.body)).toBe(true);
    }
    expect(said).toEqual([]);
  });

  it('serves both builds, with the same hash and integrity, to a fresh instance with an empty cache', async () => {
    const x = toServedFile(Buffer.from('build x'));
    const y = toServedFile(Buffer.from('build yy'));
    await instance().record(x);
    await instance().record(y);
    const restarted = instance();
    for (const file of [x, y]) {
      const read = await restarted.read(file.hash);
      expect(read?.hash).toBe(file.hash);
      expect(read?.integrity).toBe(file.integrity);
    }
  });

  it('serves a pinned URL through two app instances over one store, one restarted fresh', async () => {
    const bundleDir = join(dir, 'bundle');
    mkdirSync(bundleDir, { recursive: true });
    const bundleFile = join(bundleDir, 'taleart.js');
    writeFileSync(bundleFile, 'export const build = "shared";\n');
    const file = toServedFile(readFileSync(bundleFile));
    const servers: Server[] = [];
    const start = async (bundleFile: string): Promise<string> => {
      const server = createApp(
        unused as Pool,
        unused as FrameTypeRegistry,
        unused as MediaStorage,
        { verifier: unused as PasskeyVerifier },
        { publicApiUrl: 'https://api.example.com' },
        undefined,
        { rateLimit: null },
        { bundleFile, builds: store, buildsPrefix: P, buildsKept: 2, warn: () => undefined, stableMs: 0 },
      ).listen(0);
      servers.push(server);
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    try {
      const first = await start(bundleFile);
      await fetch(`${first}/sdk/v1/taleart.js`);
      await expect.poll(async () => (await store.listByPrefix(`${P}taleart.`)).length).toBeGreaterThan(0);
      // The second instance starts with an empty local folder and a different, newer bundle: it reads the
      // first instance's build from the store, with the same bytes (so the same SRI integrity).
      const newerFile = join(bundleDir, 'newer.js');
      writeFileSync(newerFile, 'export const build = "newer";\n');
      const second = await start(newerFile);
      expect((await fetch(`${second}/sdk/v1/taleart.js`)).status).toBe(200);
      for (const origin of [first, second]) {
        const res = await fetch(`${origin}/sdk/v1/taleart.${file.hash}.js`);
        expect(res.status).toBe(200);
        const body = Buffer.from(await res.arrayBuffer());
        expect(body.equals(file.body)).toBe(true);
        expect(toServedFile(body).integrity).toBe(file.integrity);
      }
    } finally {
      await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    }
  });

  it('prunes to the newest `keep`, keeps the build just recorded, and removes the chunks of dropped builds', async () => {
    const a = instance();
    const files = ['one', 'two two', 'three three three'].map((t) => ({
      file: toServedFile(Buffer.from(t)),
      chunk: { name: `viewer-${t.length}AAAAAA.js`, file: toServedFile(Buffer.from(`chunk ${t}`)) },
    }));
    for (const { file, chunk } of files) {
      await a.record(file, [chunk]);
      // Distinct modification times, as separate deploys would have.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await a.read(files[0].file.hash)).toBeNull();
    expect(names().some((n) => n.startsWith(`taleart.${files[0].file.hash}.`))).toBe(false);
    for (const { file, chunk } of files.slice(1)) {
      expect((await a.read(file.hash))?.hash).toBe(file.hash);
      expect(names()).toContain(`taleart.${file.hash}.${chunk.name}`);
    }
    // An older build recorded again is the newest, and stays.
    await a.record(files[1].file, [files[1].chunk]);
    expect(names()).toContain(`taleart.${files[1].file.hash}.js`);
    expect(said).toEqual([]);
  });

  it('writes one whole object when two instances record the same hash at once, with no warning', async () => {
    const file = toServedFile(Buffer.from('same build '.repeat(10_000)));
    await Promise.all([instance().record(file), instance().record(file), instance().record(file)]);
    expect(names()).toEqual([`taleart.${file.hash}.js`]);
    expect((await instance().read(file.hash))?.body.equals(file.body)).toBe(true);
    expect(said).toEqual([]);
  });

  it('finds kept builds under the prefix only', async () => {
    expect(await hasKeptBuilds(store, P)).toBe(false);
    await instance().record(toServedFile(Buffer.from('kept')));
    expect(await hasKeptBuilds(store, P)).toBe(true);
    expect(await hasKeptBuilds(store)).toBe(false);
  });
});

describe('sdkBuildsStoreFromEnv', () => {
  const media = {} as MediaStorage;
  const dir = join(tmpdir(), 'taleart-sdk-store-from-env');

  it('keeps builds in the media store under sdk-builds/ with MEDIA_STORAGE=s3, in any case and with spaces', () => {
    for (const value of ['s3', ' S3 ']) {
      const home = sdkBuildsStoreFromEnv({ MEDIA_STORAGE: value }, media, { buildsDir: dir });
      expect(home.store).toBe(media);
      expect(home.prefix).toBe('sdk-builds/');
      expect(home.where).toContain('sdk-builds/');
    }
  });

  it('keeps builds on disk in the builds folder with disk or MEDIA_STORAGE unset', () => {
    for (const env of [{}, { MEDIA_STORAGE: 'disk' }, { MEDIA_STORAGE: '' }]) {
      const home = sdkBuildsStoreFromEnv(env, media, { buildsDir: dir });
      expect(home.store).toBeInstanceOf(LocalDiskStorage);
      expect(home.store).not.toBe(media);
      expect(home.prefix).toBe('');
      expect(home.where).toBe(dir);
    }
  });

  it('keeps no builds when SDK_BUILDS_DIR is off, under S3 too', () => {
    for (const env of [{}, { MEDIA_STORAGE: 's3' }]) {
      expect(sdkBuildsStoreFromEnv(env, media, { buildsDir: null }).store).toBeNull();
    }
  });
});
