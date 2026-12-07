// How the database connection is configured when DATABASE_SSL_CA is set. The API's pool (db.ts) and
// apps/api/scripts/tale-media-rollback.mjs both use it; the script loads this file with plain Node, which strips
// the types, so keep it to erasable TypeScript, `import type` for types and no workspace imports.
import { existsSync, readFileSync } from 'node:fs';
import type { PoolConfig } from 'pg';
import { parseIntoClientConfig } from 'pg-connection-string';

/** The custom root certificate for the database's TLS: a file path or a PEM string (spine AD-25). */
export const DATABASE_SSL_CA_ENV = 'DATABASE_SSL_CA';

/**
 * Reads DATABASE_SSL_CA: the path of a PEM file when that file exists, else a PEM string (it begins
 * `-----BEGIN`). Returns the PEM text, or undefined when the variable is unset or empty. An unreadable path or a
 * value that is neither throws a message naming the variable, so the API does not start.
 */
export function databaseSslCa(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = (env[DATABASE_SSL_CA_ENV] ?? '').trim();
  if (value === '') return undefined;
  if (existsSync(value)) {
    try {
      const pem = readFileSync(value, 'utf8');
      if (!pem.includes('-----BEGIN')) throw new Error('it holds no PEM certificate');
      return pem;
    } catch (err) {
      throw new Error(`${DATABASE_SSL_CA_ENV} names a file that cannot be used: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (value.startsWith('-----BEGIN')) return value;
  throw new Error(`${DATABASE_SSL_CA_ENV} must be the path of a PEM file or a PEM certificate (starting -----BEGIN), not a missing file`);
}

/**
 * The `pg` pool or client options for a connection string and a CA.
 *
 * Without a CA, or when the string turns TLS off (`sslmode=disable`, `ssl=0`), they are the string alone.
 * Otherwise the string is parsed here and handed over in parts: given `connectionString`, `pg` replaces the `ssl`
 * option with what it reads from the string, and the CA is lost (any `sslmode`, `ssl=true`, `sslrootcert`).
 * The server's certificate and host name are then verified against the CA whatever the mode says, except
 * `sslmode=no-verify`, which asks for no verification. A client certificate named in the string is kept; a
 * `sslrootcert` in it gives way to the CA.
 */
export function databaseConnectionConfig(connectionString: string, ca: string | undefined): PoolConfig {
  if (ca === undefined) return { connectionString };
  const parsed = parseIntoClientConfig(connectionString);
  if (parsed.ssl === false) return { connectionString };
  const { cert, key } = typeof parsed.ssl === 'object' ? parsed.ssl : {};
  const noVerify = (parsed as { sslmode?: string }).sslmode === 'no-verify';
  return {
    ...parsed,
    ssl: { ca, ...(cert ? { cert } : {}), ...(key ? { key } : {}), ...(noVerify ? { rejectUnauthorized: false } : {}) },
  };
}
