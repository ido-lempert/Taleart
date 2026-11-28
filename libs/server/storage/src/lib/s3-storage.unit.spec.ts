import type { S3Client } from '@aws-sdk/client-s3';
import { mediaStorageFromEnv } from './media-storage-config';
import { LocalDiskStorage } from './local-disk-storage';
import { S3Storage, s3ClientConfig } from './s3-storage';

// What needs no store: the settings AD-22 fixes, and the keys the adapter sends.
describe('s3ClientConfig', () => {
  it('uses the SDK defaults for AWS itself', () => {
    expect(s3ClientConfig({ bucket: 'b', region: 'eu-west-1' })).toEqual({ region: 'eu-west-1' });
  });

  it('uses path-style addressing and WHEN_REQUIRED checksums for a compatible store', () => {
    expect(s3ClientConfig({ bucket: 'b', region: 'r', endpoint: 'http://localhost:3900' })).toEqual({
      region: 'r',
      endpoint: 'http://localhost:3900',
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  });
});

describe('S3Storage keys', () => {
  it('puts every key under the prefix, whatever slashes the prefix has', async () => {
    const sent: { Bucket?: string; Key?: string }[] = [];
    const client = { send: async (command: { input: { Bucket?: string; Key?: string } }) => void sent.push(command.input) } as unknown as S3Client;
    await new S3Storage({ bucket: 'b', region: 'r', prefix: '/taleart/' }, client).put('tales/a.png', Buffer.from('x'));
    await new S3Storage({ bucket: 'b', region: 'r' }, client).put('tales/a.png', Buffer.from('x'));
    expect(sent.map((s) => `${s.Bucket}:${s.Key}`)).toEqual(['b:taleart/tales/a.png', 'b:tales/a.png']);
  });

  it('refuses a key that is not plain segments before any request', async () => {
    const client = { send: async () => Promise.reject(new Error('no request expected')) } as unknown as S3Client;
    await expect(new S3Storage({ bucket: 'b', region: 'r' }, client).get('../x')).rejects.toMatchObject({ name: 'InvalidStorageKeyError' });
  });

  it('refuses a delete-by-prefix that S3 reports as partly failed', async () => {
    const client = {
      send: async (command: { constructor: { name: string } }) =>
        command.constructor.name === 'ListObjectsV2Command'
          ? { Contents: [{ Key: 'a.png', Size: 1 }] }
          : { Errors: [{ Key: 'a.png', Code: 'AccessDenied' }] },
    } as unknown as S3Client;
    await expect(new S3Storage({ bucket: 'b', region: 'r' }, client).deleteByPrefix('')).rejects.toThrow('AccessDenied');
  });
});

describe('S3Storage limits', () => {
  it('refuses a key over the 1024-byte object-key limit, prefix included, as an invalid key and before any request', async () => {
    const client = { send: async () => Promise.reject(new Error('no request expected')) } as unknown as S3Client;
    const storage = new S3Storage({ bucket: 'b', region: 'r', prefix: 'p' }, client);
    await expect(storage.put(`tales/${'a'.repeat(1020)}.png`, Buffer.from('x'))).rejects.toMatchObject({ name: 'InvalidStorageKeyError' });
    await expect(storage.stat(`${'a'.repeat(1023)}`)).rejects.toMatchObject({ name: 'InvalidStorageKeyError' });
    await expect(storage.getStream(`${'a'.repeat(1023)}`)).rejects.toMatchObject({ name: 'InvalidStorageKeyError' });
  });

  it('accepts a key that fits the limit exactly', async () => {
    const sent: string[] = [];
    const client = { send: async (command: { input: { Key?: string } }) => void sent.push(command.input.Key ?? '') } as unknown as S3Client;
    await new S3Storage({ bucket: 'b', region: 'r', prefix: 'p' }, client).put('a'.repeat(1022), Buffer.from('x'));
    expect(sent[0]).toHaveLength(1024);
  });

  it('says how many objects were removed when a later batch of a delete-by-prefix fails', async () => {
    const keys = Array.from({ length: 1500 }, (_, i) => ({ Key: `k${String(i).padStart(5, '0')}.png`, Size: 1 }));
    let deletes = 0;
    const client = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'ListObjectsV2Command') return { Contents: keys };
        deletes += 1;
        if (deletes === 2) throw new Error('connection reset');
        return {};
      },
    } as unknown as S3Client;
    await expect(new S3Storage({ bucket: 'b', region: 'r' }, client).deleteByPrefix('')).rejects.toMatchObject({
      message: expect.stringContaining('1000 object(s) were removed before it'),
      removed: 1000,
    });
  });

  it('counts the objects of a batch that S3 did delete when it reports errors for the rest', async () => {
    const client = {
      send: async (command: { constructor: { name: string } }) =>
        command.constructor.name === 'ListObjectsV2Command'
          ? { Contents: [{ Key: 'a.png', Size: 1 }, { Key: 'b.png', Size: 1 }] }
          : { Errors: [{ Key: 'b.png', Code: 'AccessDenied' }] },
    } as unknown as S3Client;
    await expect(new S3Storage({ bucket: 'b', region: 'r' }, client).deleteByPrefix('')).rejects.toMatchObject({
      message: expect.stringContaining('1 object(s) were removed before it'),
      removed: 1,
    });
  });
});

describe('mediaStorageFromEnv', () => {
  it('is the disk under MEDIA_DIR when MEDIA_STORAGE is unset, empty or disk', async () => {
    for (const env of [{}, { MEDIA_STORAGE: '' }, { MEDIA_STORAGE: 'disk', MEDIA_DIR: '/tmp/x' }]) {
      expect((await mediaStorageFromEnv(env)).storage).toBeInstanceOf(LocalDiskStorage);
    }
    expect(((await mediaStorageFromEnv({ MEDIA_DIR: '/tmp/x' })).storage as LocalDiskStorage).root).toBe('/tmp/x');
  });

  it('builds the S3 adapter from its variables', async () => {
    const got = await mediaStorageFromEnv({ MEDIA_STORAGE: 's3', S3_BUCKET: 'b', S3_REGION: 'r', S3_ENDPOINT: 'http://h:1', S3_PREFIX: 'p' });
    expect(got.storage).toBeInstanceOf(S3Storage);
    expect(got.description).toContain('bucket b');
  });

  it('names what is missing or wrong', async () => {
    await expect(mediaStorageFromEnv({ MEDIA_STORAGE: 's3', S3_REGION: 'r' })).rejects.toThrow('S3_BUCKET');
    await expect(mediaStorageFromEnv({ MEDIA_STORAGE: 's3', S3_BUCKET: 'b' })).rejects.toThrow('S3_REGION');
    await expect(mediaStorageFromEnv({ MEDIA_STORAGE: 'ftp' })).rejects.toThrow('MEDIA_STORAGE');
  });
});

describe('S3Storage refusals', () => {
  it('lets a missing bucket fail instead of reading as a missing key', async () => {
    const client = { send: async () => Promise.reject(Object.assign(new Error('x'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } })) } as unknown as S3Client;
    await expect(new S3Storage({ bucket: 'b', region: 'r' }, client).stat('a.png')).rejects.toThrow('x');
  });

  it('refuses a ranged read the store answered without a Content-Range', async () => {
    let destroyed = false;
    const body = { destroy: () => void (destroyed = true) };
    const client = { send: async () => ({ Body: body, ContentLength: 10 }) } as unknown as S3Client;
    await expect(new S3Storage({ bucket: 'b', region: 'r' }, client).getStream('a.bin', { start: 2, end: 4 })).rejects.toThrow('Content-Range');
    expect(destroyed).toBe(true);
  });

  it('refuses an S3_PREFIX that is not a plain folder, and keeps credentials out of the log line', async () => {
    await expect(mediaStorageFromEnv({ MEDIA_STORAGE: 's3', S3_BUCKET: 'b', S3_REGION: 'r', S3_PREFIX: '../x' })).rejects.toThrow('S3_PREFIX');
    const got = await mediaStorageFromEnv({ MEDIA_STORAGE: 's3', S3_BUCKET: 'b', S3_REGION: 'r', S3_ENDPOINT: 'https://u:secret@h:1' });
    expect(got.description).not.toContain('secret');
  });
});
