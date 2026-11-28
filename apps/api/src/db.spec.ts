import { createPool, defaultDatabaseUrl } from './db';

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
