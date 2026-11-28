import { randomUUID } from 'node:crypto';
import { mediaStorageFromEnv, type MediaStorage } from '@taleart/server-storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasKeptBuilds, sdkBuilds, SDK_BUILDS_S3_PREFIX, toServedFile } from './sdk.router';

// The SDK builds on a real S3-compatible store (AD-18, AD-22). Without S3_TEST_ENDPOINT the suite is skipped:
//   eval "$(libs/server/storage/test-backend/start.sh)"   # Garage in Docker, prints the variables below
// S3_TEST_ENDPOINT (required to run), S3_TEST_BUCKET (default taleart-test), S3_TEST_REGION (default garage);
// credentials come from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.
const endpoint = process.env['S3_TEST_ENDPOINT'];
const bucket = process.env['S3_TEST_BUCKET'] || 'taleart-test';
const region = process.env['S3_TEST_REGION'] || 'garage';

const suite = endpoint ? describe : describe.skip;
suite(endpoint ? 'SDK builds on S3 at ' + endpoint : 'SDK builds on S3 (skipped: set S3_TEST_ENDPOINT, start a backend with libs/server/storage/test-backend/start.sh)', () => {
  const P = SDK_BUILDS_S3_PREFIX;
  let store: MediaStorage;
  let said: string[];
  // Each test gets its own S3_PREFIX, removed afterwards.
  beforeEach(async () => {
    ({ storage: store } = await mediaStorageFromEnv({
      MEDIA_STORAGE: 's3',
      S3_BUCKET: bucket,
      S3_REGION: region,
      S3_ENDPOINT: endpoint,
      S3_PREFIX: `sdk-builds-test-${randomUUID()}`,
    }));
    said = [];
  });
  afterEach(async () => void (await store.deleteByPrefix('')));
  const instance = (keep = 2) => sdkBuilds(store, keep, (msg) => said.push(msg), P);

  it('serves both builds to two instances, and to one restarted with an empty cache, with the same integrity', async () => {
    const x = toServedFile(Buffer.from('build x'));
    const y = toServedFile(Buffer.from('build yy'));
    await instance().record(x);
    await instance().record(y);
    for (const side of [instance(), instance()]) {
      for (const file of [x, y]) {
        const read = await side.read(file.hash);
        expect(read?.body.equals(file.body)).toBe(true);
        expect(read?.integrity).toBe(file.integrity);
      }
    }
    expect(said).toEqual([]);
  });

  it('prunes to the newest `keep`, keeps the build just recorded, and drops the chunks of dropped builds', async () => {
    const a = instance();
    const files = ['one', 'two two', 'three three three'].map((t) => ({
      file: toServedFile(Buffer.from(t)),
      chunk: { name: `viewer-${t.length}AAAAAA.js`, file: toServedFile(Buffer.from(`chunk ${t}`)) },
    }));
    for (const { file, chunk } of files) {
      await a.record(file, [chunk]);
      // S3 modification times have a one-second resolution.
      await new Promise((resolve) => setTimeout(resolve, 1100));
    }
    const keys = (await store.listByPrefix(P)).map((e) => e.key);
    expect(keys.some((k) => k.startsWith(`${P}taleart.${files[0].file.hash}.`))).toBe(false);
    for (const { file, chunk } of files.slice(1)) {
      expect((await a.read(file.hash))?.hash).toBe(file.hash);
      expect(keys).toContain(`${P}taleart.${file.hash}.${chunk.name}`);
    }
    expect(await a.read(files[0].file.hash)).toBeNull();
    expect(await hasKeptBuilds(store, P)).toBe(true);
    expect(said).toEqual([]);
  }, 30_000);

  it('writes one whole object when two instances record the same hash at once, with no warning', async () => {
    const file = toServedFile(Buffer.from('same build '.repeat(10_000)));
    await Promise.all([instance().record(file), instance().record(file), instance().record(file)]);
    expect((await store.listByPrefix(P)).map((e) => e.key)).toEqual([`${P}taleart.${file.hash}.js`]);
    expect((await instance().read(file.hash))?.body.equals(file.body)).toBe(true);
    expect(said).toEqual([]);
  });
});
