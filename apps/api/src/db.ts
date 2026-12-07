import { migrateAccess, migrateLimiterCounters, migrateZoneKeys, withClient } from '@taleart/server-access';
import { migrateAnalytics } from '@taleart/server-analytics';
import { migrateInteractive } from '@taleart/server-interactive';
import { copyZonePlacements, migrateTales } from '@taleart/server-tales';
import { migrateTargeting } from '@taleart/server-targeting';
import { foldStagesIntoZones, migrateZones } from '@taleart/server-zones';
import type { DbConnection } from '@taleart/server-access';
import { Pool } from 'pg';
import { DATABASE_SSL_CA_ENV, databaseConnectionConfig, databaseSslCa } from './database-tls';
import { logLine } from './http/request-context';

export const defaultDatabaseUrl =
  'postgres://taleart:taleart@localhost:5432/taleart';

/** The pool's size when DATABASE_POOL_MAX is not set. */
export const DEFAULT_DATABASE_POOL_MAX = 20;

/** How many connections the API's pool holds: DATABASE_POOL_MAX, else {@link DEFAULT_DATABASE_POOL_MAX}. */
export function databasePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env['DATABASE_POOL_MAX']);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_DATABASE_POOL_MAX;
}

/**
 * Connections the import worker leaves to the API's requests: its media copies
 * use at most the pool's size less these at once, so dashboard reads and
 * progress polls are not starved while an import runs.
 */
export const DATABASE_CONNECTIONS_FOR_REQUESTS = 6;

export function createPool(connectionString?: string, max = databasePoolMax()): Pool {
  const url = connectionString || process.env['DATABASE_URL'] || defaultDatabaseUrl;
  // Unset DATABASE_SSL_CA leaves the options exactly as they were before it existed (database-tls.ts).
  const ca = databaseSslCa();
  const config = databaseConnectionConfig(url, ca);
  // Only a connection string that turns TLS off keeps `connectionString` when a CA is set.
  if (ca !== undefined && config.connectionString !== undefined) {
    logLine('warn', `${DATABASE_SSL_CA_ENV} is not used: DATABASE_URL turns TLS off`);
  }
  const pool = new Pool({ ...config, max });
  // An idle client whose connection the database ends (a restart, a terminated backend) makes the
  // pool emit `error`; without a listener Node would exit. The pool drops that client by itself.
  pool.on('error', (err) => {
    logLine('error', 'idle database connection failed', undefined, { error: { name: err.name, message: err.message } });
  });
  return pool;
}

// Each module owns its migrations. They run in dependency order:
// access (projects) first, then zones, which references projects, then
// tales, which references zones, then targeting, whose tag links reference
// tale groups. The access module's zone keys reference zones, so their
// migration is a separate step after zones; the limiter counters (AD-21) have no references and follow them. The zones module's fold of stages
// and extra frames into zones (AD-17) runs after tales, because each new zone
// gets copies of its original zone's placements through the tales module
// (AD-14). The interactive module's responses reference tales (and are deleted
// with them). The analytics events reference projects only. The last step drops the tables of the removed
// import feature.
// Forward migration that retires the import feature: drops its four tables (job queue and reports, source-to-record
// links, copied-media keys, last-written record fields) with their indexes. Nothing else referenced them, and
// no column of another table was added by the feature. A fresh database has none, hence IF EXISTS.
async function dropImportTables(db: DbConnection): Promise<void> {
  await db.query('DROP TABLE IF EXISTS import_records, import_media, import_links, import_jobs');
}

export const migrations: ReadonlyArray<{ module: string; run: (db: DbConnection) => Promise<void> }> = [
  { module: 'access', run: migrateAccess },
  { module: 'zones', run: migrateZones },
  { module: 'access (zone keys)', run: migrateZoneKeys },
  { module: 'access (limiter counters)', run: migrateLimiterCounters },
  { module: 'tales', run: migrateTales },
  {
    module: 'zones (stages and frames into zones)',
    run: async (db) => {
      await foldStagesIntoZones(db, { copyPlacements: copyZonePlacements });
    },
  },
  { module: 'targeting', run: migrateTargeting },
  { module: 'interactive', run: migrateInteractive },
  { module: 'analytics', run: migrateAnalytics },
  { module: 'retire import tables', run: dropImportTables },
];

/**
 * The schema version this release needs (spine AD-20): a whole number, raised by one in any change to a module's
 * migration (a new step, an edited step). The migrate role writes it to `taleart_schema_version` when the migrations
 * are done; a task started with TALEART_MIGRATE=off compares it with the row, and runs only when the row is at least
 * this. Hashes of the steps cannot say older from newer, so a person raises it; process-roles.spec.ts pins the step list, so
 * adding, removing or renaming a step fails there until the version is looked at (an edit inside a step is not caught).
 */
export const SCHEMA_VERSION = 2;

/** Creates the table of the schema version (one row) and raises its value to {@link SCHEMA_VERSION}, never lowering it: an older release's migrate run leaves a newer row as it is. */
export async function writeSchemaVersion(db: DbConnection, version = SCHEMA_VERSION): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS taleart_schema_version (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    version integer NOT NULL,
    written_at timestamptz NOT NULL DEFAULT now()
  )`);
  await db.query(
    `INSERT INTO taleart_schema_version (id, version) VALUES (true, $1)
     ON CONFLICT (id) DO UPDATE SET version = GREATEST(taleart_schema_version.version, EXCLUDED.version), written_at = now()`,
    [version],
  );
}

/** The version the migrate role last wrote, or null when the table or its row does not exist (no migrate run has finished). */
export async function readSchemaVersion(db: Pick<Pool, 'query'>): Promise<number | null> {
  try {
    const { rows } = await db.query<{ version: number }>('SELECT version FROM taleart_schema_version WHERE id');
    return rows.length > 0 ? Number(rows[0].version) : null;
  } catch (err) {
    // 42P01: undefined_table, a database no release has migrated.
    if ((err as { code?: string }).code === '42P01') return null;
    throw err;
  }
}

// Serializes migrations across API processes starting at once: their
// "if not exists" checks would otherwise race (AD-6 status columns, for one).
const MIGRATION_LOCK_SQL = "SELECT pg_advisory_lock(hashtextextended('taleart:migrations', 0))";
const MIGRATION_UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtextextended('taleart:migrations', 0))";

/**
 * TALE_MEDIA_MIGRATION (Tale Studio R16): `on` (the default) writes each tale's media into its
 * documents, at start and on every media write; `off` writes none, for a fleet that still runs the
 * previous release, which refuses documents with a `taleMedia` element. Deploy the new release to
 * every instance with `off`, then restart them with `on`.
 */
export function taleMediaMigrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env['TALE_MEDIA_MIGRATION'] ?? 'on').trim().toLowerCase() !== 'off';
}

// Runs every module's migration, in order, on one connection holding the
// migration lock, then writes the schema version. Safe to run on every start. The environment's
// runtime flags are not applied here: main.ts applies them at start in every role (applyRuntimeFlags).
export async function migrate(pool: Pool): Promise<void> {
  // withClient: a session the database ends while migrations run (a restart, a terminated backend)
  // fails `migrate` with its error, and the API does not start, rather than pg crashing the process.
  // The migration lock goes with that session. A connection whose work or unlock failed is dropped.
  await withClient(
    pool,
    async (client) => {
      await client.query(MIGRATION_LOCK_SQL);
      try {
        for (const migration of migrations) {
          await migration.run(client);
        }
        await writeSchemaVersion(client);
      } finally {
        if (!client.lost()) await client.query(MIGRATION_UNLOCK_SQL);
      }
    },
    { discardOnError: true },
  );
}
