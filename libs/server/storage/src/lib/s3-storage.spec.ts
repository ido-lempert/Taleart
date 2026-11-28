import { randomUUID } from 'node:crypto';
import { S3Storage } from './s3-storage';
import { describeStoragePortContract, streamOf } from './storage-contract';

// The S3 adapter against a real S3-compatible store (AD-18). Without S3_TEST_ENDPOINT the suite is skipped:
//   eval "$(libs/server/storage/test-backend/start.sh)"   # Garage in Docker, prints the variables below
// S3_TEST_ENDPOINT (required to run), S3_TEST_BUCKET (default taleart-test), S3_TEST_REGION (default garage);
// credentials come from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, as for the real adapter.
const endpoint = process.env['S3_TEST_ENDPOINT'];
const bucket = process.env['S3_TEST_BUCKET'] || 'taleart-test';
const region = process.env['S3_TEST_REGION'] || 'garage';

const suite = endpoint ? describe : describe.skip;
suite(endpoint ? 'S3Storage against ' + endpoint : 'S3Storage (skipped: set S3_TEST_ENDPOINT, start a backend with libs/server/storage/test-backend/start.sh)', () => {
  // Each test gets its own folder in the bucket, removed afterwards.
  const fresh = (prefix = `contract-${randomUUID()}`) => new S3Storage({ bucket, region, endpoint, prefix });

  describeStoragePortContract('S3Storage', async () => {
    const storage = fresh();
    return { storage, cleanup: async () => void (await storage.deleteByPrefix('')) };
  });

  describe('S3Storage specifics', () => {
    let storage: S3Storage;
    beforeEach(() => {
      storage = fresh();
    });
    afterEach(async () => void (await storage.deleteByPrefix('')));

    it('keeps each prefix to itself', async () => {
      const other = fresh(`other-${randomUUID()}`);
      try {
        await storage.put('tales/a.png', Buffer.from('a'));
        await other.put('tales/a.png', Buffer.from('b'));
        expect((await storage.get('tales/a.png'))?.toString()).toBe('a');
        expect((await storage.listByPrefix('')).map((e) => e.key)).toEqual(['tales/a.png']);
        expect(await other.deleteByPrefix('')).toBe(1);
        expect((await storage.get('tales/a.png'))?.toString()).toBe('a');
      } finally {
        await other.deleteByPrefix('');
      }
    });

    it('lists and deletes past one page and one DeleteObjects call (1,001 objects)', async () => {
      const keys = Array.from({ length: 1001 }, (_, i) => `bulk/${String(i).padStart(4, '0')}.bin`);
      for (let at = 0; at < keys.length; at += 50) {
        await Promise.all(keys.slice(at, at + 50).map((key) => storage.put(key, Buffer.from('x'))));
      }
      expect((await storage.listByPrefix('bulk/')).map((e) => e.key)).toEqual(keys);
      expect(await storage.deleteByPrefix('bulk/')).toBe(1001);
      expect(await storage.listByPrefix('')).toEqual([]);
    }, 120_000);

    it('stores and reads a 12 MB stream in parts, ranged', async () => {
      const big = Buffer.alloc(12 * 1024 * 1024);
      for (let i = 0; i < big.length; i++) big[i] = i % 251;
      await storage.putStream(
        'tales/big.bin',
        (async function* () {
          for (let at = 0; at < big.length; at += 1024 * 1024) yield big.subarray(at, at + 1024 * 1024);
        })(),
      );
      const ranged = await storage.getStream('tales/big.bin', { start: 6_000_000, end: 7_000_000 });
      expect(ranged).toMatchObject({ size: big.length, start: 6_000_000, end: 7_000_000 });
      const parts: Buffer[] = [];
      for await (const part of streamOf(ranged)) parts.push(part as Buffer);
      expect(Buffer.concat(parts).equals(big.subarray(6_000_000, 7_000_001))).toBe(true);
      expect((await storage.get('tales/big.bin'))?.equals(big)).toBe(true);
    }, 60_000);
  });
});
