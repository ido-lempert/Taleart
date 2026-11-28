import { resolve } from 'node:path';
import { LocalDiskStorage } from './local-disk-storage';
import type { MediaStorage } from './media-storage';

type Env = Record<string, string | undefined>;

// The address for the log: no user name or password a URL may carry.
const withoutCredentials = (address: string): string => {
  try {
    const url = new URL(address);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return '(invalid address)';
  }
};

const clean = (value: string | undefined): string => (value ?? '').trim();

/**
 * The media storage the environment selects (AD-18): `MEDIA_STORAGE` unset, empty or `disk` is the local disk under
 * `MEDIA_DIR` (default `.data/media`); `s3` is the S3 adapter with `S3_BUCKET`, `S3_REGION`, optional `S3_ENDPOINT` and
 * `S3_PREFIX`. The cloud SDK is loaded only for `s3`, so a disk install never touches it. Throws for anything else.
 */
export async function mediaStorageFromEnv(env: Env): Promise<{ storage: MediaStorage; description: string }> {
  const mode = clean(env['MEDIA_STORAGE']).toLowerCase() || 'disk';
  if (mode === 'disk') {
    const storage = new LocalDiskStorage(resolve(clean(env['MEDIA_DIR']) || '.data/media'));
    return { storage, description: `Storing media in ${storage.root}` };
  }
  if (mode !== 's3') throw new Error(`MEDIA_STORAGE must be disk or s3, not ${JSON.stringify(mode)}`);
  const bucket = clean(env['S3_BUCKET']);
  const region = clean(env['S3_REGION']);
  if (!bucket) throw new Error('MEDIA_STORAGE=s3 needs S3_BUCKET');
  if (!region) throw new Error('MEDIA_STORAGE=s3 needs S3_REGION');
  const endpoint = clean(env['S3_ENDPOINT']) || undefined;
  const prefix = clean(env['S3_PREFIX']) || undefined;
  if (prefix && (/[\\]/.test(prefix) || prefix.split('/').some((part, i, all) => (part === '' && i > 0 && i < all.length - 1) || part === '.' || part === '..'))) {
    throw new Error(`S3_PREFIX must be a plain folder such as taleart or taleart/media, not ${JSON.stringify(prefix)}`);
  }
  const { S3Storage } = await import('./s3-storage');
  const storage = new S3Storage({ bucket, region, endpoint, prefix });
  return { storage, description: `Storing media in S3 bucket ${bucket}${prefix ? ` under ${prefix}` : ''}${endpoint ? ` at ${withoutCredentials(endpoint)}` : ''}` };
}
