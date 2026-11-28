// Public interface of the storage module (AD-11). Media goes through the
// MediaStorage port by key; content stores only the key, never a path or URL.
export {
  type MediaStorage,
  type StoredObjectInfo,
  type StoredEntry,
  type StoredStream,
  type ByteRange,
  InvalidStorageKeyError,
  InvalidStorageRangeError,
} from './lib/media-storage';
export { LocalDiskStorage } from './lib/local-disk-storage';
export { mediaStorageFromEnv } from './lib/media-storage-config';
