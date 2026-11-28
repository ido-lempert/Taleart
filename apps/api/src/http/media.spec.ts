import { Readable } from 'node:stream';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MediaStorage } from '@taleart/server-storage';
import { InvalidStorageRangeError } from '@taleart/server-storage';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { cacheSecondsFromEnv, sendMediaStream } from './media';

const bytes = Buffer.from('0123456789');

// A storage whose `get` throws, so any whole-file buffer fails the test.
function stubStorage(overrides: Partial<MediaStorage> = {}): MediaStorage {
  return {
    get: () => Promise.reject(new Error('buffered a whole file')),
    stat: async () => ({ size: bytes.length, modifiedAt: new Date(0), validator: 'v' }),
    getStream: async (_key, range) => {
      const start = range?.start ?? 0;
      const end = Math.min(range?.end ?? bytes.length - 1, bytes.length - 1);
      if (start > end) throw new InvalidStorageRangeError('k', range ?? { start });
      return { stream: Readable.from([bytes.subarray(start, end + 1)]), size: bytes.length, start, end };
    },
    ...overrides,
  } as unknown as MediaStorage;
}

describe('sendMediaStream', () => {
  let server: Server;

  async function serve(storage: MediaStorage): Promise<string> {
    const app = express();
    app.use(async (req, res, next) => {
      try {
        if (!(await sendMediaStream(req, res, storage, 'k'))) res.status(404).end();
      } catch (err) {
        next(err);
      }
    });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends the whole object, one range, or refuses an unsatisfiable one, never calling get', async () => {
    const at = await serve(stubStorage());
    const whole = await fetch(at);
    expect([whole.status, whole.headers.get('content-length'), whole.headers.get('accept-ranges')]).toEqual([200, '10', 'bytes']);
    expect(await whole.text()).toBe('0123456789');
    const part = await fetch(at, { headers: { Range: 'bytes=2-4' } });
    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 2-4/10', '234']);
    const open = await fetch(at, { headers: { Range: 'bytes=7-' } });
    expect([open.status, open.headers.get('content-range'), await open.text()]).toEqual([206, 'bytes 7-9/10', '789']);
    const bad = await fetch(at, { headers: { Range: 'bytes=20-30' } });
    expect([bad.status, bad.headers.get('content-range')]).toEqual([416, 'bytes */10']);
    for (const range of ['items=0-1', 'bytes=0-1,4-5']) {
      const odd = await fetch(at, { headers: { Range: range } });
      expect([odd.status, await odd.text()]).toEqual([200, '0123456789']);
    }
  });

  it('answers HEAD with the headers and opens no stream', async () => {
    let opened = 0;
    const at = await serve(stubStorage({ getStream: async () => (opened++, null) }));
    const res = await fetch(at, { method: 'HEAD' });
    expect([res.status, res.headers.get('content-length'), await res.text(), opened]).toEqual([200, '10', '', 0]);
  });

  it('reports a missing object by returning false, before and after the stat', async () => {
    const at = await serve(stubStorage({ stat: async () => null }));
    expect((await fetch(at)).status).toBe(404);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const gone = await serve(stubStorage({ getStream: async () => null }));
    const res = await fetch(gone);
    expect([res.status, res.headers.get('accept-ranges')]).toEqual([404, null]);
  });

  it('closes the stream when the client goes away', async () => {
    let destroyed!: () => void;
    const closed = new Promise<void>((resolve) => (destroyed = resolve));
    const endless = new Readable({ read() { this.push(Buffer.alloc(16 * 1024)); } });
    endless.on('close', destroyed);
    const at = await serve(
      stubStorage({ getStream: async () => ({ stream: endless, size: 1e9, start: 0, end: 1e9 - 1 }), stat: async () => ({ size: 1e9, modifiedAt: new Date(0), validator: 'v' }) }),
    );
    await new Promise<void>((resolve, reject) => {
      const req = request(at, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => undefined);
      req.on('error', reject);
      req.end();
    }).catch(() => undefined);
    await closed;
    expect(endless.destroyed).toBe(true);
  });

  it('destroys the response when the stream fails', async () => {
    const broken = new Readable({ read() { this.destroy(new Error('disk gone')); } });
    const at = await serve(stubStorage({ getStream: async () => ({ stream: broken, size: 10, start: 0, end: 9 }) }));
    await expect(fetch(at).then((r) => r.text())).rejects.toThrow();
  });
});

describe('cacheSecondsFromEnv', () => {
  it('reads a whole number of seconds and treats anything else as no window', () => {
    expect([undefined, '', '0', '90', ' 5 ', '-1', 'abc', '1.5'].map(cacheSecondsFromEnv)).toEqual([0, 0, 0, 90, 5, 0, 0, 0]);
  });
});
