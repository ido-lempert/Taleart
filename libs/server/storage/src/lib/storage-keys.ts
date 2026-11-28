import { InvalidStorageKeyError } from './media-storage';

// Plain relative segments only (the rule the disk adapter enforces): no empty, '.', '..' or backslash segments.
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const PARTIAL = /^[A-Za-z0-9._-]+$/;

/** Throws InvalidStorageKeyError unless `key` is a relative, slash-separated name of plain segments. */
export function assertStorageKey(key: string): void {
  if (typeof key !== 'string' || !key.split('/').every((segment) => SEGMENT.test(segment))) throw new InvalidStorageKeyError(key);
}

/** Throws InvalidStorageKeyError unless `prefix` is `''`, a folder (`tales/`) or a partial name (`tales/ab`). */
export function assertStoragePrefix(prefix: string): void {
  if (typeof prefix !== 'string' || prefix.startsWith('/') || prefix.includes('\\')) throw new InvalidStorageKeyError(prefix);
  const cut = prefix.lastIndexOf('/');
  const folder = cut < 0 ? '' : prefix.slice(0, cut);
  const partial = prefix.slice(cut + 1);
  const folderOk = folder === '' || folder.split('/').every((segment) => SEGMENT.test(segment));
  const partialOk = partial === '' || (PARTIAL.test(partial) && partial !== '.' && partial !== '..');
  if (!folderOk || !partialOk) throw new InvalidStorageKeyError(prefix);
}
