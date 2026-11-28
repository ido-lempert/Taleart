import { setTaleMediaDocumentsEnabled } from '@taleart/server-tales';
import type { Pool } from 'pg';
import { migrate, readSchemaVersion, SCHEMA_VERSION, taleMediaMigrationEnabled } from './db';

/** `TALEART_MIGRATE` (spine AD-20): `auto` migrates at start, `only` migrates then exits 0, `off` never migrates. */
export const MIGRATE_ENV = 'TALEART_MIGRATE';
/** `TALEART_JOBS`: `on` runs the background jobs, `off` declares a web-only task. */
export const JOBS_ENV = 'TALEART_JOBS';
/** `TALEART_SWEEP`: `dry-run` logs what the orphan-file sweepers would remove, `on` removes it, `off` never schedules them. */
export const SWEEP_ENV = 'TALEART_SWEEP';
/** `TALEART_SWEEP_INTERVAL_HOURS`: how often the sweepers run. */
export const SWEEP_INTERVAL_ENV = 'TALEART_SWEEP_INTERVAL_HOURS';

/** `EVENT_PARTITIONING` (story 14.11): `on` lets the jobs task move `analytics_events` to a month-partitioned table; `off` (default) changes nothing. */
export const EVENT_PARTITIONING_ENV = 'EVENT_PARTITIONING';

export const DEFAULT_SWEEP_INTERVAL_HOURS = 24;

export type MigrateRole = 'auto' | 'only' | 'off';
export type SweepMode = 'dry-run' | 'on' | 'off';
export type EventPartitioning = 'on' | 'off';

/** What this process is for: whether it migrates, runs its background jobs, and what its sweepers do. */
export interface ProcessRoles {
  migrate: MigrateRole;
  jobs: boolean;
  sweep: SweepMode;
  sweepIntervalHours: number;
  eventPartitioning: EventPartitioning;
}

type Env = Record<string, string | undefined>;

function choice<T extends string>(env: Env, name: string, values: readonly T[], fallback: T): T {
  const value = (env[name] ?? '').trim().toLowerCase();
  if (value === '') return fallback;
  if ((values as readonly string[]).includes(value)) return value as T;
  throw new Error(`${name} must be one of ${values.join(', ')}, not "${env[name]}"`);
}

/**
 * Reads the process roles. An empty value counts as unset; an unknown value throws a message naming the
 * variable, so the API does not start. With nothing set: migrate at start, jobs on, sweepers dry-run (R28).
 */
export function processRolesFromEnv(env: Env = process.env): ProcessRoles {
  const migrate = choice(env, MIGRATE_ENV, ['auto', 'only', 'off'] as const, 'auto');
  const jobs = choice(env, JOBS_ENV, ['on', 'off'] as const, 'on') === 'on';
  const sweep = choice(env, SWEEP_ENV, ['dry-run', 'on', 'off'] as const, 'dry-run');
  const rawHours = (env[SWEEP_INTERVAL_ENV] ?? '').trim();
  let sweepIntervalHours = DEFAULT_SWEEP_INTERVAL_HOURS;
  if (rawHours !== '') {
    sweepIntervalHours = Number(rawHours);
    if (!Number.isInteger(sweepIntervalHours) || sweepIntervalHours < 1) {
      throw new Error(`${SWEEP_INTERVAL_ENV} must be a whole number of hours, at least 1, not "${rawHours}"`);
    }
  }
  const eventPartitioning = choice(env, EVENT_PARTITIONING_ENV, ['on', 'off'] as const, 'off');
  return { migrate, jobs, sweep, sweepIntervalHours, eventPartitioning };
}

/**
 * Applies the environment-derived runtime flags (TALE_MEDIA_MIGRATION). Called once at start in every role,
 * before migrate, so a task that does not migrate (and a migrate-only task) honours them too.
 */
export function applyRuntimeFlags(env: Env = process.env): void {
  setTaleMediaDocumentsEnabled(taleMediaMigrationEnabled(env));
}

/** True when a schema row of `version` is enough for a release that needs `needed`: a newer one is accepted. */
export function schemaIsCurrent(version: number | null, needed: number = SCHEMA_VERSION): boolean {
  return version !== null && version >= needed;
}

/** The schema check of readiness and of the 503 gate (AD-20, AD-25). */
export interface SchemaWatch {
  /** Reads the row now: resolves when it is current, rejects with a message saying what the row holds. */
  check: () => Promise<void>;
  /** The result of the last read: false until a read has found the row current. */
  isCurrent: () => boolean;
  /** Re-reads every `pollMs` until the row is current (a migrate task finished) or the signal aborts; resolves true when current. */
  untilCurrent: (signal: AbortSignal, pollMs?: number) => Promise<boolean>;
}

export function createSchemaWatch(
  read: () => Promise<number | null>,
  needed: number = SCHEMA_VERSION,
  log: (level: 'info' | 'warn' | 'error', message: string) => void = () => undefined,
): SchemaWatch {
  let current = false;
  const check = async () => {
    const version = await read();
    current = schemaIsCurrent(version, needed);
    if (!current) {
      throw new Error(
        version === null
          ? `the database has no schema version row; this release needs ${needed} (run a ${MIGRATE_ENV}=only task)`
          : `the database schema is at version ${version}; this release needs ${needed} (run a ${MIGRATE_ENV}=only task)`,
      );
    }
  };
  const untilCurrent = async (signal: AbortSignal, pollMs = 10_000): Promise<boolean> => {
    let warned = false;
    while (!signal.aborted) {
      try {
        await check();
        return true;
      } catch (err) {
        if (!warned) {
          log('warn', `Not ready: ${err instanceof Error ? err.message : String(err)}. Serving 503 until it is.`);
          warned = true;
        }
      }
      await new Promise<void>((done) => {
        const timer = setTimeout(done, pollMs);
        timer.unref();
        signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
      });
    }
    return false;
  };
  return { check, isCurrent: () => current, untilCurrent };
}

/** A schema watch over a pool's version row. */
export function schemaWatchFor(pool: Parameters<typeof readSchemaVersion>[0], log?: Parameters<typeof createSchemaWatch>[2]): SchemaWatch {
  return createSchemaWatch(() => readSchemaVersion(pool), SCHEMA_VERSION, log);
}

/**
 * Carries out TALEART_MIGRATE: `auto` and `only` migrate (writing the schema version), `off` does not.
 * Returns `done` when the process has nothing more to do (`only`: the pool is closed, the caller returns and
 * the process ends with 0), else `continue`. A migration failure throws, so the process exits non-zero.
 */
export async function runMigrateRole(
  pool: Pool,
  roles: Pick<ProcessRoles, 'migrate'>,
  log: (level: 'info' | 'warn' | 'error', message: string) => void = () => undefined,
  migrateFn: (pool: Pool) => Promise<void> = migrate,
): Promise<'continue' | 'done'> {
  if (roles.migrate === 'off') {
    log('info', `Migrations skipped (${MIGRATE_ENV}=off): this process expects a ${MIGRATE_ENV}=only task to have run`);
    return 'continue';
  }
  await migrateFn(pool);
  if (roles.migrate === 'only') {
    log('info', `Migrations done, schema version ${SCHEMA_VERSION} (${MIGRATE_ENV}=only): exiting`);
    await pool.end();
    return 'done';
  }
  return 'continue';
}
