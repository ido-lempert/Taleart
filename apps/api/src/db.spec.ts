import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseConnectionConfig, databaseSslCa } from './database-tls';
import { createPool, defaultDatabaseUrl } from './db';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBdummy\n-----END CERTIFICATE-----\n';


describe('createPool', () => {
  const previous = process.env['DATABASE_URL'];
  afterEach(() => {
    if (previous === undefined) delete process.env['DATABASE_URL'];
    else process.env['DATABASE_URL'] = previous;
  });

  it('treats an empty DATABASE_URL as unset, so the default applies', async () => {
    process.env['DATABASE_URL'] = '';
    const pool = createPool();
    expect(pool.options.connectionString).toBe(defaultDatabaseUrl);
    await pool.end();
  });

  it('uses DATABASE_URL when it is set', async () => {
    process.env['DATABASE_URL'] = 'postgres://u:p@example:5432/x';
    const pool = createPool();
    expect(pool.options.connectionString).toBe('postgres://u:p@example:5432/x');
    await pool.end();
  });
});

describe('DATABASE_SSL_CA', () => {
  const dir = mkdtempSync(join(tmpdir(), 'taleart-ca-'));
  const file = join(dir, 'root.pem');
  writeFileSync(file, PEM);
  const empty = join(dir, 'empty.pem');
  writeFileSync(empty, 'not a certificate');

  it('is unset when missing or empty', () => {
    expect(databaseSslCa({})).toBeUndefined();
    expect(databaseSslCa({ DATABASE_SSL_CA: '  ' })).toBeUndefined();
  });

  it('reads a PEM file by its path, or takes a PEM string', () => {
    expect(databaseSslCa({ DATABASE_SSL_CA: file })).toBe(PEM);
    expect(databaseSslCa({ DATABASE_SSL_CA: PEM })).toBe(PEM.trim());
  });

  it('stops with a message naming the variable for a missing path, a non-PEM file or a directory', () => {
    expect(() => databaseSslCa({ DATABASE_SSL_CA: join(dir, 'missing.pem') })).toThrow('DATABASE_SSL_CA');
    expect(() => databaseSslCa({ DATABASE_SSL_CA: empty })).toThrow('DATABASE_SSL_CA');
    expect(() => databaseSslCa({ DATABASE_SSL_CA: dir })).toThrow('DATABASE_SSL_CA');
  });

  const BASE = 'postgres://u:p%40ss@example:6543/x';
  const PARTS = { user: 'u', password: 'p@ss', host: 'example', port: 6543, database: 'x' };

  it('gives the connection string alone without a CA, whatever it says', () => {
    for (const query of ['', '?sslmode=require', '?sslmode=disable', '?sslrootcert=/no/such/file']) {
      expect(databaseConnectionConfig(BASE + query, undefined)).toEqual({ connectionString: BASE + query });
    }
  });

  it.each(['', '?sslmode=require', '?sslmode=prefer', '?sslmode=verify-ca', '?sslmode=verify-full', '?ssl=true', '?uselibpqcompat=true&sslmode=require'])(
    'hands over the parts with a verifying CA, and no connection string to override it, for "%s"',
    (query) => {
      const config = databaseConnectionConfig(BASE + query, PEM);
      expect(config).toMatchObject(PARTS);
      expect(config.connectionString).toBeUndefined();
      expect(config.ssl).toStrictEqual({ ca: PEM });
    },
  );

  it('keeps other parameters of the string', () => {
    expect(databaseConnectionConfig(`${BASE}?sslmode=require&application_name=a&options=-c%20x%3D1`, PEM)).toMatchObject({
      application_name: 'a',
      options: '-c x=1',
    });
  });

  it('keeps a client certificate of the string, and replaces its sslrootcert with the CA', () => {
    const config = databaseConnectionConfig(`${BASE}?sslcert=${file}&sslkey=${file}&sslrootcert=${empty}`, PEM);
    expect(config.ssl).toStrictEqual({ ca: PEM, cert: PEM, key: PEM });
  });

  it('leaves sslmode=no-verify unverified, and a string that turns TLS off plain', () => {
    expect(databaseConnectionConfig(`${BASE}?sslmode=no-verify`, PEM).ssl).toStrictEqual({ ca: PEM, rejectUnauthorized: false });
    for (const query of ['?sslmode=disable', '?ssl=0']) {
      expect(databaseConnectionConfig(BASE + query, PEM)).toEqual({ connectionString: BASE + query });
    }
  });

  it('gives the pool ssl.ca only when set, and builds it as before when unset', async () => {
    const previous = process.env['DATABASE_SSL_CA'];
    try {
      delete process.env['DATABASE_SSL_CA'];
      const plain = createPool('postgres://u:p@example:5432/x?sslmode=require');
      expect(plain.options.ssl).toBeUndefined();
      expect(plain.options.connectionString).toBe('postgres://u:p@example:5432/x?sslmode=require');
      await plain.end();
      process.env['DATABASE_SSL_CA'] = file;
      const withCa = createPool('postgres://u:p@example:5432/x?sslmode=require', 3);
      expect(withCa.options.ssl).toStrictEqual({ ca: PEM });
      expect(withCa.options.connectionString).toBeUndefined();
      expect(withCa.options.max).toBe(3);
      await withCa.end();
      process.env['DATABASE_SSL_CA'] = 'nonsense';
      expect(() => createPool('postgres://u:p@example:5432/x')).toThrow('DATABASE_SSL_CA');
    } finally {
      if (previous === undefined) delete process.env['DATABASE_SSL_CA'];
      else process.env['DATABASE_SSL_CA'] = previous;
    }
  });
});
