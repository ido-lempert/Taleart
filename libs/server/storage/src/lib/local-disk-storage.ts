import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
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

/** What a write in progress is named: `<key>.<uuid>.tmp`, renamed to the key once complete. */
const TEMP_SUFFIX = '.tmp';

/** Opens a file; tests pass a stand-in to exercise short writes. */
export type OpenFile = (path: string, flags: string) => Promise<Pick<FileHandle, 'write' | 'sync' | 'close'>>;

// Plain relative segments only: no empty, '.', '..' or backslash segments.
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

const isGone = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

// Follows links like a read does; null for a missing path or anything that is not a file.
async function statFile(path: string): Promise<Stats | null> {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? info : null;
}

const infoOf = (info: Stats): StoredObjectInfo => ({
  size: info.size,
  modifiedAt: info.mtime,
  validator: `${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}`,
});

/** The default storage adapter (AD-11): one file per key under a root folder. */
export class LocalDiskStorage implements MediaStorage {
  /** The absolute folder every key is stored under. */
  readonly root: string;

  constructor(
    root: string,
    private readonly openFile: OpenFile = open,
  ) {
    this.root = resolve(root);
  }

  async put(key: string, data: Buffer): Promise<void> {
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    // Write next to the target, then rename, so a reader never sees half a file.
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, data);
      await rename(temp, path);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }

  async putStream(key: string, chunks: AsyncIterable<Uint8Array>): Promise<void> {
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}${TEMP_SUFFIX}`;
    // The temp file is open before any chunk is read, so a failure can always remove it.
    const file = await this.openFile(temp, 'wx');
    try {
      try {
        for await (const chunk of chunks) {
          // A write may take only part of a chunk: write the rest until it is all on disk.
          for (let written = 0; written < chunk.length; ) {
            const { bytesWritten } = await file.write(chunk, written, chunk.length - written);
            if (bytesWritten <= 0) throw new Error('The storage write made no progress');
            written += bytesWritten;
          }
        }
        // On disk before the name points at it, so a crash never leaves a short file under the key.
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, path);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }

  async stat(key: string): Promise<StoredObjectInfo | null> {
    const info = await statFile(this.pathOf(key));
    return info ? infoOf(info) : null;
  }

  async getStream(key: string, range?: ByteRange): Promise<StoredStream | null> {
    const path = this.pathOf(key);
    let handle: FileHandle;
    try {
      handle = await open(path, 'r');
    } catch (err) {
      if (isGone(err)) return null;
      throw err;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        return null;
      }
      const size = info.size;
      let start = 0;
      let end = size - 1;
      if (range) {
        const asked = range.end ?? size - 1;
        if (
          !Number.isInteger(range.start) ||
          range.start < 0 ||
          !Number.isInteger(asked) ||
          range.start >= size ||
          range.start > asked
        ) {
          throw new InvalidStorageRangeError(key, range);
        }
        start = range.start;
        end = Math.min(asked, size - 1);
      }
      if (size === 0) {
        await handle.close();
        return { stream: Readable.from([]), size, start: 0, end: -1 };
      }
      // The stream owns the handle and closes it when it ends or is destroyed.
      const stream = handle.createReadStream({ start, end, autoClose: true });
      return { stream, size, start, end };
    } catch (err) {
      await handle.close().catch(() => undefined);
      throw err;
    }
  }

  async listByPrefix(prefix: string): Promise<StoredEntry[]> {
    const { folder, partial } = this.splitPrefix(prefix);
    const entries: StoredEntry[] = [];
    await this.walk(folder, partial, entries);
    return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    const entries = await this.listByPrefix(prefix);
    for (const entry of entries) await rm(this.pathOf(entry.key), { force: true });
    return entries.length;
  }

  /**
   * Removes temporary files that writes left behind (a crash between write and
   * rename) and that are older than `olderThanMs`, under a folder key (`''` is
   * the root). Returns how many it removed. A younger temporary file may belong
   * to a write in progress.
   */
  async removeStaleTemporaryFiles(folder: string, olderThanMs: number, now = Date.now()): Promise<number> {
    const dir = folder === '' ? this.root : this.pathOf(folder);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if (isGone(err)) return 0;
      throw err;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(TEMP_SUFFIX)) continue;
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || now - info.mtimeMs < olderThanMs) continue;
      await rm(path, { force: true });
      removed++;
    }
    return removed;
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.pathOf(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathOf(key), { force: true });
  }

  // Collects the keys under `folder` (a key such as `tales`, '' for the root) whose
  // name from the folder on starts with `partial`, walking sub-folders.
  private async walk(folder: string, partial: string, into: StoredEntry[]): Promise<void> {
    const dir = folder === '' ? this.root : this.pathOf(folder);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if (isGone(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return;
      throw err;
    }
    for (const name of names) {
      if (!name.startsWith(partial) || name.endsWith(TEMP_SUFFIX) || !SEGMENT.test(name)) continue;
      const key = folder === '' ? name : `${folder}/${name}`;
      const info = await lstat(join(dir, name)).catch(() => null);
      if (info?.isDirectory()) {
        await this.walk(key, '', into);
      } else {
        const file = await statFile(join(dir, name));
        if (file) into.push({ key, size: file.size, modifiedAt: file.mtime });
      }
    }
  }

  // Splits a prefix at its last '/': the folder to walk and the start of a name in it.
  private splitPrefix(prefix: string): { folder: string; partial: string } {
    if (typeof prefix !== 'string' || prefix.startsWith('/') || prefix.includes('\\')) {
      throw new InvalidStorageKeyError(prefix);
    }
    const cut = prefix.lastIndexOf('/');
    const folder = cut < 0 ? '' : prefix.slice(0, cut);
    const partial = prefix.slice(cut + 1);
    if ((folder !== '' && !folder.split('/').every((s) => SEGMENT.test(s))) || (partial !== '' && !/^[A-Za-z0-9._-]+$/.test(partial)) || partial === '..' || partial === '.') {
      throw new InvalidStorageKeyError(prefix);
    }
    return { folder, partial };
  }

  // Maps a key to a file under the root, refusing any key that would escape it.
  private pathOf(key: string): string {
    if (typeof key !== 'string' || isAbsolute(key) || !key.split('/').every((s) => SEGMENT.test(s))) {
      throw new InvalidStorageKeyError(key);
    }
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new InvalidStorageKeyError(key);
    return path;
  }
}
