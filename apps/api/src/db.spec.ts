import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, databaseSslCa, defaultDatabaseUrl, sslWithCa } from './db';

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

  it('keeps the verify behaviour sslmode implies', () => {
    expect(sslWithCa('postgres://h/d', undefined)).toBeUndefined();
    expect(sslWithCa('postgres://h/d?sslmode=require', PEM)).toEqual({ ca: PEM });
    expect(sslWithCa('postgres://h/d?sslmode=verify-full', PEM)).toEqual({ ca: PEM });
    expect(sslWithCa('postgres://h/d', PEM)).toEqual({ ca: PEM });
    expect(sslWithCa('postgres://h/d?sslmode=no-verify', PEM)).toEqual({ ca: PEM, rejectUnauthorized: false });
    expect(sslWithCa('postgres://h/d?sslmode=disable', PEM)).toBeUndefined();
  });

  it('gives the pool ssl.ca only when set, and builds it as before when unset', async () => {
    const previous = process.env['DATABASE_SSL_CA'];
    try {
      delete process.env['DATABASE_SSL_CA'];
      const plain = createPool('postgres://u:p@example:5432/x?sslmode=require');
      expect(plain.options.ssl).toBeUndefined();
      await plain.end();
      process.env['DATABASE_SSL_CA'] = file;
      const withCa = createPool('postgres://u:p@example:5432/x?sslmode=require');
      expect(withCa.options.ssl).toEqual({ ca: PEM });
      expect(withCa.options.connectionString).toBe('postgres://u:p@example:5432/x?sslmode=require');
      await withCa.end();
      process.env['DATABASE_SSL_CA'] = 'nonsense';
      expect(() => createPool('postgres://u:p@example:5432/x')).toThrow('DATABASE_SSL_CA');
    } finally {
      if (previous === undefined) delete process.env['DATABASE_SSL_CA'];
      else process.env['DATABASE_SSL_CA'] = previous;
    }
  });
});
