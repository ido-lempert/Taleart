import { createHash, timingSafeEqual } from 'node:crypto';
import type express from 'express';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import type { Pool } from 'pg';
import { ErrorCodes } from '@taleart/contract';
import { errorBody } from './errors';
import type { FinishedRequest } from './request-context';

/** `on` serves `/metrics` (Prometheus text) to a bearer token; `off` (the default) leaves the path a 404. */
export const METRICS_ENV = 'TALEART_METRICS';
/** The bearer token a scrape sends; needed when metrics are on. Never logged. */
export const METRICS_TOKEN_ENV = 'TALEART_METRICS_TOKEN';
/** Where the endpoint is served, beside the API rather than under `/api/v1`. */
export const METRICS_PATH = '/metrics';

export interface MetricsOptions {
  /** The bearer token a scrape must send. */
  token: string;
}

/**
 * Reads TALEART_METRICS and TALEART_METRICS_TOKEN. Returns null when metrics are off. A value other than
 * `on` or `off`, or `on` with no token, throws a message that names the variable, so the API does not start.
 */
export function metricsFromEnv(env: Record<string, string | undefined>): MetricsOptions | null {
  const value = (env[METRICS_ENV] ?? '').trim().toLowerCase();
  if (value === '' || value === 'off') return null;
  if (value !== 'on') throw new Error(`${METRICS_ENV} must be on or off, not ${JSON.stringify(env[METRICS_ENV])}`);
  const token = (env[METRICS_TOKEN_ENV] ?? '').trim();
  if (token === '') throw new Error(`${METRICS_ENV}=on needs ${METRICS_TOKEN_ENV}: set the bearer token a scrape sends`);
  return { token };
}

/** `2xx`, `4xx`, ... : status classes keep the label's cardinality small. */
const statusClass = (status: number): string => `${Math.floor(status / 100)}xx`;

const sameToken = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export interface AppMetrics {
  registry: Registry;
  /** Counts one finished request; the request-context middleware calls it. */
  observe: (request: FinishedRequest) => void;
  /** The `/metrics` handler: 401 without the token, else the registry as Prometheus text. */
  handler: express.RequestHandler;
}

/**
 * The metrics of one app instance, in their own registry (not prom-client's global one), so tests can
 * build many apps. Process and runtime metrics, a request counter and duration histogram labelled by
 * route pattern, method and status class, and the pool's size read from the pool at scrape time.
 */
export function createMetrics(pool: Pool, options: MetricsOptions): AppMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const requests = new Counter({
    name: 'taleart_http_requests_total',
    help: 'HTTP requests handled, by route pattern, method and status class',
    labelNames: ['route', 'method', 'status'],
    registers: [registry],
  });
  const duration = new Histogram({
    name: 'taleart_http_request_duration_seconds',
    help: 'HTTP request duration in seconds, by route pattern, method and status class',
    labelNames: ['route', 'method', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const poolGauge = (name: string, help: string, read: () => number) =>
    new Gauge({
      name,
      help,
      registers: [registry],
      collect() {
        this.set(read());
      },
    });
  poolGauge('taleart_db_pool_total', 'Connections the database pool holds (idle and in use)', () => pool.totalCount);
  poolGauge('taleart_db_pool_idle', 'Idle connections in the database pool', () => pool.idleCount);
  poolGauge('taleart_db_pool_waiting', 'Requests waiting for a database connection', () => pool.waitingCount);

  return {
    registry,
    observe: (request) => {
      const labels = { route: request.route, method: request.method, status: statusClass(request.status) };
      requests.inc(labels);
      duration.observe(labels, request.durationMs / 1000);
    },
    handler: async (req, res, next) => {
      const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
      if (!match || !sameToken(match[1], options.token)) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="TaleArt metrics"');
        res.setHeader('Cache-Control', 'no-store');
        res.status(401).json(errorBody(ErrorCodes.unauthenticated, `${METRICS_PATH} needs Authorization: Bearer <${METRICS_TOKEN_ENV}>`));
        return;
      }
      try {
        const text = await registry.metrics();
        res.setHeader('Content-Type', registry.contentType);
        res.setHeader('Cache-Control', 'no-store');
        res.end(text);
      } catch (err) {
        next(err);
      }
    },
  };
}
