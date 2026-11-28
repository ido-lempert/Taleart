import { MemoryLimiterStore, PostgresLimiterStore, type LimiterStore } from '@taleart/server-access';
import type { Pool } from 'pg';

export const LIMITER_STORE_ENV = 'LIMITER_STORE';
export const INSTANCES_ENV = 'TALEART_INSTANCES';

export type LimiterStoreKind = 'memory' | 'postgres';

/** LIMITER_STORE: `memory` (the default) or `postgres`. Anything else throws a message naming the variable. */
export function limiterStoreKindFromEnv(env: NodeJS.ProcessEnv = process.env): LimiterStoreKind {
  const value = (env[LIMITER_STORE_ENV] ?? '').trim().toLowerCase();
  if (value === '' || value === 'memory') return 'memory';
  if (value === 'postgres') return 'postgres';
  throw new Error(`${LIMITER_STORE_ENV} must be memory or postgres, not "${env[LIMITER_STORE_ENV]}"`);
}

/**
 * TALEART_INSTANCES: how many API instances the deployment runs (a whole number from 1, default 1). The deployment
 * declares it; nothing counts the instances (honour system, spine AD-21).
 */
export function instancesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env[INSTANCES_ENV] ?? '').trim();
  if (raw === '') return 1;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${INSTANCES_ENV} must be a whole number from 1, not "${env[INSTANCES_ENV]}"`);
  }
  return value;
}

/**
 * Reads both variables and refuses a declared fleet on the memory store: with more than one instance each would keep
 * its own counters and multiply a guesser's allowance. Throws a message naming both variables. Runs before the
 * database opens.
 */
export function limiterSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): { kind: LimiterStoreKind; instances: number } {
  const kind = limiterStoreKindFromEnv(env);
  const instances = instancesFromEnv(env);
  if (instances > 1 && kind !== 'postgres') {
    throw new Error(
      `${INSTANCES_ENV}=${instances} declares more than one API instance, which needs ${LIMITER_STORE_ENV}=postgres: ` +
        `with the memory store each instance counts its own failed sign-ins and a guesser's allowance is multiplied by ${instances}. ` +
        `Set ${LIMITER_STORE_ENV}=postgres, or ${INSTANCES_ENV}=1 for a single instance.`,
    );
  }
  return { kind, instances };
}

/** The store the credential limiters use: counters in this process, or in the database every instance shares. */
export function limiterStoreFor(kind: LimiterStoreKind, pool: Pool): LimiterStore {
  return kind === 'postgres' ? new PostgresLimiterStore(pool) : new MemoryLimiterStore();
}

/**
 * A line for a process that runs no jobs while the limiter keeps its counters in PostgreSQL, or null. The hourly delete
 * of ended counters is a background job: at least one task of the deployment must run with TALEART_JOBS=on, or the
 * table keeps a row for every distinct key it has seen. The process cannot see its siblings, so this only reminds.
 */
export function limiterJobsNote(kind: LimiterStoreKind, jobsOn: boolean): string | null {
  if (kind !== 'postgres' || jobsOn) return null;
  return `${LIMITER_STORE_ENV}=postgres with TALEART_JOBS=off: this process never deletes ended limiter counters; keep at least one task of the deployment on TALEART_JOBS=on or the limiter_counters table only grows`;
}
