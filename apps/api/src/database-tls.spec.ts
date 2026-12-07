// DATABASE_SSL_CA against a real PostgreSQL with TLS: a throwaway container whose server certificate is signed
// by a CA made here, with the name `localhost` only. Needs Docker and the openssl command; skipped without them.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool } from './db';

const IMAGE = 'postgres:16-alpine';

function works(command: string, args: string[]): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore', timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

const missing = [
  ...(works('docker', ['version', '--format', '{{.Server.Version}}']) ? [] : ['Docker (no daemon answers)']),
  ...(works('openssl', ['version']) ? [] : ['the openssl command']),
];
if (missing.length > 0) console.warn(`SKIPPED the database TLS tests: they need ${missing.join(' and ')}.`);

/** A CA, and a server certificate it signed for the DNS name `localhost` (no IP address). */
function certificates(dir: string): { ca: string; otherCa: string; cert: string; key: string } {
  const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  const authority = (name: string) =>
    ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=taleart-test-${name}`, '-keyout', `${name}.key`, '-out', `${name}.crt`);
  authority('ca');
  authority('other');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr');
  writeFileSync(join(dir, 'server.ext'), 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n');
  ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'server.ext', '-out', 'server.crt');
  const read = (file: string) => readFileSync(join(dir, file), 'utf8');
  return { ca: join(dir, 'ca.crt'), otherCa: join(dir, 'other.crt'), cert: read('server.crt'), key: read('server.key') };
}

describe.skipIf(missing.length > 0)('DATABASE_SSL_CA against PostgreSQL with TLS', () => {
  const name = `taleart-tls-test-${process.pid}-${Date.now()}`;
  const previous = process.env['DATABASE_SSL_CA'];
  let dir = '';
  let port = '';
  let files: ReturnType<typeof certificates>;

  const url = (query = '', host = 'localhost') => `postgres://postgres:tlstest@${host}:${port}/postgres${query}`;

  /** Connects as the API would and says whether the session is encrypted. */
  async function encrypted(connectionString: string, ca: string | undefined): Promise<boolean> {
    if (ca === undefined) delete process.env['DATABASE_SSL_CA'];
    else process.env['DATABASE_SSL_CA'] = ca;
    const pool = createPool(connectionString, 1);
    try {
      const { rows } = await pool.query<{ ssl: boolean }>('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
      return rows[0].ssl;
    } finally {
      await pool.end();
    }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'taleart-tls-'));
    files = certificates(dir);
    // The certificate and key go in through the environment, so nothing is mounted from this machine.
    execFileSync(
      'docker',
      ['run', '-d', '--name', name, '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=tlstest', '-e', 'TLS_CERT', '-e', 'TLS_KEY', '--entrypoint', 'sh', IMAGE, '-c',
        'printf %s "$TLS_CERT" > /tmp/server.crt && printf %s "$TLS_KEY" > /tmp/server.key && chown postgres /tmp/server.crt /tmp/server.key && chmod 600 /tmp/server.key && ' +
          'exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key'],
      { env: { ...process.env, TLS_CERT: files.cert, TLS_KEY: files.key }, stdio: 'ignore', timeout: 120_000 },
    );
    port = execFileSync('docker', ['port', name, '5432'], { encoding: 'utf8' }).trim().split('\n')[0].split(':').pop() as string;
    // The image's first, temporary server listens on its socket only, so an answer over TCP is the real one.
    const until = Date.now() + 60_000;
    for (;;) {
      try {
        await encrypted(url('?sslmode=disable'), undefined);
        break;
      } catch (err) {
        if (Date.now() > until) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }, 180_000);

  afterAll(() => {
    if (previous === undefined) delete process.env['DATABASE_SSL_CA'];
    else process.env['DATABASE_SSL_CA'] = previous;
    works('docker', ['rm', '-f', '-v', name]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it.each(['', '?sslmode=require', '?sslmode=verify-full', '?sslmode=verify-ca', '?sslmode=prefer', '?ssl=true', '?uselibpqcompat=true&sslmode=require'])(
    'verifies the server against the CA for a URL ending "%s"',
    async (query) => {
      await expect(encrypted(url(query), files.ca)).resolves.toBe(true);
    },
  );

  it.each(['', '?sslmode=require', '?sslmode=verify-full', '?uselibpqcompat=true&sslmode=require'])(
    'refuses a server signed by another CA, for a URL ending "%s"',
    async (query) => {
      await expect(encrypted(url(query), files.otherCa)).rejects.toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
    },
  );

  it.each(['', '?sslmode=require', '?sslmode=verify-full', '?uselibpqcompat=true&sslmode=require'])(
    'checks the host name: a certificate for localhost is refused at 127.0.0.1, for a URL ending "%s"',
    async (query) => {
      await expect(encrypted(url(query, '127.0.0.1'), files.ca)).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    },
  );

  it('keeps sslmode=disable plain and sslmode=no-verify unverified, with a CA set', async () => {
    await expect(encrypted(url('?sslmode=disable'), files.otherCa)).resolves.toBe(false);
    await expect(encrypted(url('?sslmode=no-verify', '127.0.0.1'), files.otherCa)).resolves.toBe(true);
  });

  it('lets the rollback script, run by plain Node, verify against the same CA', () => {
    const script = join(__dirname, '../scripts/tale-media-rollback.mjs');
    let output = '';
    try {
      execFileSync(process.execPath, [script], {
        env: { ...process.env, DATABASE_URL: url('?sslmode=verify-full'), DATABASE_SSL_CA: files.ca },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      output = String((err as { stderr: string }).stderr);
    }
    // The empty database has no tales table: reaching that error means the TLS connection was made.
    expect(output).toContain('relation "tales" does not exist');
  });

  it('behaves as before without a CA', async () => {
    await expect(encrypted(url(), undefined)).resolves.toBe(false);
    await expect(encrypted(url('?sslmode=require'), undefined)).rejects.toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
    await expect(encrypted(url('?sslmode=no-verify'), undefined)).resolves.toBe(true);
  });
});
