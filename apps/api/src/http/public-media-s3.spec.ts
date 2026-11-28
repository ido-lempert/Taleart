import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mediaStorageFromEnv, type MediaStorage } from '@taleart/server-storage';
import express from 'express';
import type { Pool } from 'pg';
import { publicMediaRouter } from './public-media.router';
import { errorHandler } from './errors';

// Publication stays the API's call with the S3 adapter too (AD-22): the router asks the database, then reads the
// bucket. Needs an S3-compatible store (S3_TEST_ENDPOINT; `libs/server/storage/test-backend/start.sh`), else skipped.
const published = new Set<string>();
vi.mock('@taleart/server-tales', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findPublishedMedia: async (_pool: unknown, key: string) => (published.has(key) ? { key, contentType: 'image/png' } : null),
  findPublishedFont: async () => null,
}));

const endpoint = process.env['S3_TEST_ENDPOINT'];
const suite = endpoint ? describe : describe.skip;
suite(endpoint ? 'public media on S3' : 'public media on S3 (skipped: set S3_TEST_ENDPOINT)', () => {
  let storage: MediaStorage;
  let server: Server;
  let origin: string;
  const prefix = `api-${randomUUID()}`;
  const bucket = process.env['S3_TEST_BUCKET'] || 'taleart-test';

  beforeAll(async () => {
    ({ storage } = await mediaStorageFromEnv({
      MEDIA_STORAGE: 's3',
      S3_BUCKET: bucket,
      S3_REGION: process.env['S3_TEST_REGION'] || 'garage',
      S3_ENDPOINT: endpoint,
      S3_PREFIX: prefix,
    }));
    const app = express();
    app.use('/media', publicMediaRouter({} as Pool, storage));
    app.use(errorHandler);
    server = app.listen(0);
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server?.close();
    await storage?.deleteByPrefix('');
  });

  it('serves published media from the bucket, ranges included, and 404s unpublished media that is in the bucket', async () => {
    await storage.put('tales/live.png', Buffer.from('0123456789'));
    await storage.put('tales/draft.png', Buffer.from('secret'));
    published.add('tales/live.png');

    const live = await fetch(`${origin}/media/tales/live.png`);
    expect(live.status).toBe(200);
    expect(Buffer.from(await live.arrayBuffer()).toString()).toBe('0123456789');
    const part = await fetch(`${origin}/media/tales/live.png`, { headers: { Range: 'bytes=2-4' } });
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer()).toString()).toBe('234');

    expect((await fetch(`${origin}/media/tales/draft.png`)).status).toBe(404);
    published.delete('tales/live.png');
    expect((await fetch(`${origin}/media/tales/live.png`)).status).toBe(404);
  });

  it('keeps the bucket itself private: an unsigned request for the object is refused', async () => {
    await storage.put('tales/private.png', Buffer.from('x'));
    const direct = await fetch(`${endpoint}/${bucket}/${prefix}/tales/private.png`);
    expect(direct.status).toBeGreaterThanOrEqual(400);
    expect(direct.status).toBeLessThan(500);
  });
});
