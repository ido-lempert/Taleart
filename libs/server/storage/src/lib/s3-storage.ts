import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'node:stream';
import {
  InvalidStorageKeyError,
  InvalidStorageRangeError,
  type ByteRange,
  type MediaStorage,
  type StoredEntry,
  type StoredObjectInfo,
  type StoredStream,
} from './media-storage';
import { assertStorageKey, assertStoragePrefix } from './storage-keys';

/** Where the S3 adapter stores objects. Credentials come from the standard AWS chain (environment, profile, instance role). */
export interface S3StorageConfig {
  bucket: string;
  region: string;
  /** An S3-compatible store's address; selects path-style addressing and WHEN_REQUIRED checksums (AD-22). */
  endpoint?: string;
  /** A folder inside the bucket every key lives under (`taleart` and `taleart/` are the same). */
  prefix?: string;
}

/** The client settings for a config (exported for the unit test of AD-22's compatible-store settings). */
export function s3ClientConfig(config: S3StorageConfig): S3ClientConfig {
  const settings: S3ClientConfig = { region: config.region };
  if (config.endpoint) {
    settings.endpoint = config.endpoint;
    settings.forcePathStyle = true;
    // Newer SDKs add CRC32 checksums to every call; stores that do not know them fail unless it is only when required.
    settings.requestChecksumCalculation = 'WHEN_REQUIRED';
    settings.responseChecksumValidation = 'WHEN_REQUIRED';
  }
  return settings;
}

/** S3 refuses an object key longer than this many UTF-8 bytes (prefix included) with an error of its own. */
const MAX_OBJECT_KEY_BYTES = 1024;

const statusOf = (err: unknown): number | undefined => (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
// A missing key only: NoSuchBucket is also a 404 and must surface as the error it is.
const isMissing = (err: unknown): boolean => {
  const name = (err as { name?: string }).name;
  return name === 'NoSuchKey' || name === 'NotFound' || (statusOf(err) === 404 && name !== 'NoSuchBucket');
};
// Keys the adapter itself refuses (folder markers, spaces) are not listed, as the disk adapter skips them.
const usable = (key: string): boolean => {
  try {
    assertStorageKey(key);
    return !key.endsWith('.tmp');
  } catch {
    return false;
  }
};

/**
 * The S3 storage adapter (AD-22). The bucket stays private: the API decides what is public and streams the
 * object. Reads stream (no whole-file buffer); writes of a stream go up in multipart parts.
 */
export class S3Storage implements MediaStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  /** '' or a folder ending in '/'. */
  private readonly prefix: string;

  constructor(config: S3StorageConfig, client?: S3Client) {
    this.client = client ?? new S3Client(s3ClientConfig(config));
    this.bucket = config.bucket;
    const folder = (config.prefix ?? '').replace(/^\/+|\/+$/g, '');
    this.prefix = folder === '' ? '' : `${folder}/`;
  }

  // Plain-segment keys only, and short enough for S3: a key the store would refuse is this adapter's own InvalidStorageKeyError.
  private checked(key: string): string {
    assertStorageKey(key);
    if (Buffer.byteLength(this.prefix + key) > MAX_OBJECT_KEY_BYTES) throw new InvalidStorageKeyError(key);
    return this.prefix + key;
  }

  async put(key: string, data: Buffer): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.checked(key), Body: data }));
  }

  async putStream(key: string, chunks: AsyncIterable<Uint8Array>): Promise<void> {
    const objectKey = this.checked(key);
    // The source's own error is what the caller gets, whatever the SDK wraps it in.
    let failure: { error: unknown } | null = null;
    async function* watched(): AsyncGenerator<Uint8Array> {
      try {
        yield* chunks;
      } catch (error) {
        failure = { error };
        throw error;
      }
    }
    const upload = new Upload({
      client: this.client,
      params: { Bucket: this.bucket, Key: objectKey, Body: Readable.from(watched(), { objectMode: false }) },
      leavePartsOnError: false,
    });
    try {
      await upload.done();
    } catch (err) {
      throw (failure as { error: unknown } | null)?.error ?? err;
    }
  }

  async get(key: string): Promise<Buffer | null> {
    const got = await this.open(key);
    if (!got) return null;
    const parts: Buffer[] = [];
    for await (const part of got.stream) parts.push(Buffer.from(part as Uint8Array));
    return Buffer.concat(parts);
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.checked(key) }));
  }

  async stat(key: string): Promise<StoredObjectInfo | null> {
    const objectKey = this.checked(key);
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: objectKey }));
      return { size: head.ContentLength ?? 0, modifiedAt: head.LastModified ?? new Date(0), validator: head.ETag ?? '' };
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  async getStream(key: string, range?: ByteRange): Promise<StoredStream | null> {
    this.checked(key);
    if (range) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || start < 0 || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
        throw new InvalidStorageRangeError(key, range);
      }
    }
    return this.open(key, range);
  }

  async listByPrefix(prefix: string): Promise<StoredEntry[]> {
    assertStoragePrefix(prefix);
    const entries: StoredEntry[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.prefix + prefix, ContinuationToken: token }),
      );
      for (const object of page.Contents ?? []) {
        if (object.Key === undefined || !usable(object.Key.slice(this.prefix.length))) continue;
        entries.push({ key: object.Key.slice(this.prefix.length), size: object.Size ?? 0, modifiedAt: object.LastModified ?? new Date(0) });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    const entries = await this.listByPrefix(prefix);
    let removed = 0;
    // DeleteObjects takes at most 1000 keys per call. A failure after earlier batches names how many were removed.
    const failed = (reason: string, cause?: unknown): Error =>
      Object.assign(new Error(removed > 0 ? `${reason} (${removed} object(s) were removed before it)` : reason), { removed, cause });
    for (let at = 0; at < entries.length; at += 1000) {
      const batch = entries.slice(at, at + 1000);
      let result;
      try {
        result = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: batch.map((entry) => ({ Key: this.prefix + entry.key })), Quiet: false },
          }),
        );
      } catch (err) {
        throw removed > 0 ? failed(err instanceof Error ? err.message : String(err), err) : err;
      }
      if (result.Errors?.length) {
        const first = result.Errors[0];
        removed += batch.length - result.Errors.length;
        throw failed(`S3 could not delete ${result.Errors.length} object(s), such as ${first.Key}: ${first.Code} ${first.Message ?? ''}`.trim());
      }
      removed += batch.length;
    }
    return removed;
  }

  // GetObject as a stream; null for a missing key, InvalidStorageRangeError when S3 refuses the range (416).
  private async open(key: string, range?: ByteRange): Promise<StoredStream | null> {
    const objectKey = this.checked(key);
    let res;
    try {
      res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
          Range: range ? `bytes=${range.start}-${range.end ?? ''}` : undefined,
        }),
      );
    } catch (err) {
      if (isMissing(err)) return null;
      if (statusOf(err) === 416 || (err as { name?: string }).name === 'InvalidRange') {
        throw new InvalidStorageRangeError(key, range ?? { start: 0 });
      }
      throw err;
    }
    const stream = res.Body as Readable;
    if (range) {
      // A ranged read must come back as a range; a store that ignores Range would hand over the whole object.
      const parsed = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.ContentRange ?? '');
      if (!parsed) {
        stream.destroy();
        if (res.ContentLength === 0) throw new InvalidStorageRangeError(key, range);
        throw new Error(`The S3 store did not answer the byte range ${range.start}-${range.end ?? ''} of ${key} with a Content-Range`);
      }
      return { stream, size: Number(parsed[3]), start: Number(parsed[1]), end: Number(parsed[2]) };
    }
    const size = res.ContentLength ?? 0;
    return { stream, size, start: 0, end: size - 1 };
  }
}
