import type express from 'express';
import type { Pool } from 'pg';
import type { MediaStorage } from '@taleart/server-storage';
import { logLine } from './request-context';

/** A key no object ever has: `stat` of it answers null on a healthy store, and a thrown error on an unreachable one. */
export const READY_PROBE_KEY = 'ready-probe/missing';

/** A check that has not answered by then counts as failed, so a probe never hangs on a dead database. */
export const READY_CHECK_TIMEOUT_MS = 3000;

/** One readiness check: resolves when healthy, rejects when not. */
export interface ReadyCheck {
  name: string;
  run: () => Promise<void>;
}

/**
 * The readiness checks, in the order they run (spine AD-25): database, storage and, when a schema watch
 * is given, `schema`. The list is the one place a check is added, and the answer names each.
 */
export function readyChecks(pool: Pool, storage: MediaStorage, schema?: { check: () => Promise<void> }): ReadyCheck[] {
  return [
    { name: 'database', run: async () => void (await pool.query('SELECT 1')) },
    // A missing key is healthy (null); only a failure to ask is not.
    { name: 'storage', run: async () => void (await storage.stat(READY_PROBE_KEY)) },
    // The schema row is at least the version this release needs (AD-20). Left out when no watch is given (tests).
    ...(schema ? [{ name: 'schema', run: schema.check }] : []),
  ];
}

/**
 * `GET /api/v1/ready`: 200 `{status:'ok'}` when every check passes, else 503
 * `{status:'unavailable', checks:{<name>: 'ok'|'failed'}}`. A failure is logged with the request id, never sent.
 */
export function readyHandler(checks: ReadyCheck[], timeoutMs = READY_CHECK_TIMEOUT_MS): express.RequestHandler {
  return async (_req, res) => {
    const results: Record<string, 'ok' | 'failed'> = {};
    await Promise.all(
      checks.map(async (check) => {
        try {
          let timer: NodeJS.Timeout | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
          });
          try {
            await Promise.race([check.run(), timeout]);
          } finally {
            clearTimeout(timer);
          }
          results[check.name] = 'ok';
        } catch (err) {
          results[check.name] = 'failed';
          logLine('error', `readiness check ${check.name} failed`, err);
        }
      }),
    );
    const ordered = Object.fromEntries(checks.map((check) => [check.name, results[check.name]]));
    res.setHeader('Cache-Control', 'no-store');
    if (Object.values(ordered).every((result) => result === 'ok')) res.json({ status: 'ok' });
    else res.status(503).json({ status: 'unavailable', checks: ordered });
  };
}
