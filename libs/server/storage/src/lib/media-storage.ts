import type { Readable } from 'node:stream';

/**
 * The media storage port (AD-11): put, get and delete bytes by key. A key is a
 * relative, slash-separated name such as `tales/<uuid>.png`. Adapters decide
 * where the bytes live; callers never see a path or URL.
 */
export interface MediaStorage {
  /** Stores `data` under `key`, replacing anything already there. */
  put(key: string, data: Buffer): Promise<void>;
  /**
   * Stores the bytes `chunks` yields under `key`, replacing anything already
   * there, without holding the whole file in memory. When `chunks` throws,
   * nothing is stored under `key` and that error is passed on unchanged.
   */
  putStream(key: string, chunks: AsyncIterable<Uint8Array>): Promise<void>;
  /** The bytes stored under `key`, or null when there are none. */
  get(key: string): Promise<Buffer | null>;
  /** Removes what is stored under `key`. Removing a missing key is not an error. */
  delete(key: string): Promise<void>;
  /** Size, last write and validator of `key`, or null when nothing is stored there. */
  stat(key: string): Promise<StoredObjectInfo | null>;
  /**
   * The bytes of `key` as a stream, whole or the inclusive `range` (an `end`
   * past the size is clamped). Null when the key is missing. Rejects with
   * `InvalidStorageRangeError` for a range that selects no bytes. Closing the
   * stream frees the handle.
   */
  getStream(key: string, range?: ByteRange): Promise<StoredStream | null>;
  /**
   * Every stored key that starts with the plain string `prefix` (S3 semantics:
   * `tales/` is a folder, `tales/ab` a partial name, `''` everything), nested
   * keys included, sorted by key.
   */
  listByPrefix(prefix: string): Promise<StoredEntry[]>;
  /** Removes every key that starts with `prefix` and returns how many it removed. */
  deleteByPrefix(prefix: string): Promise<number>;
  /**
   * Optional housekeeping for adapters that leave temporary files: removes
   * those under `folder` (`''` is the root) older than `olderThanMs`.
   */
  removeStaleTemporaryFiles?(folder: string, olderThanMs: number): Promise<number>;
}

/** What `stat` knows about a stored object. The validator changes when its bytes are replaced. */
export interface StoredObjectInfo {
  size: number;
  modifiedAt: Date;
  validator: string;
}

/** One stored key as `listByPrefix` reports it. */
export interface StoredEntry {
  key: string;
  size: number;
  modifiedAt: Date;
}

/** An inclusive byte range; a missing `end` reads to the end of the object. */
export interface ByteRange {
  start: number;
  end?: number;
}

/** A stored object's bytes `start..end` (inclusive) of an object `size` bytes long. */
export interface StoredStream {
  stream: Readable;
  size: number;
  start: number;
  end: number;
}

/** Thrown for a byte range that selects no bytes of the object. */
export class InvalidStorageRangeError extends Error {
  constructor(
    readonly key: string,
    readonly range: ByteRange,
  ) {
    super(`Invalid byte range ${range.start}-${range.end ?? ''} for storage key ${JSON.stringify(key)}`);
    this.name = 'InvalidStorageRangeError';
  }
}

/** Thrown for a key an adapter refuses, such as one that would leave its storage root. */
export class InvalidStorageKeyError extends Error {
  constructor(readonly key: string) {
    super(`Invalid storage key: ${JSON.stringify(key)}`);
    this.name = 'InvalidStorageKeyError';
  }
}
