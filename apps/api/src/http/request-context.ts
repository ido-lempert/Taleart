import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type express from 'express';

/** The header that carries a request's id, in the request (from a proxy) and in the response (spine AD-25). */
export const REQUEST_ID_HEADER = 'X-Request-Id';

/** An id a proxy sends is accepted only in this shape; anything else is replaced by a generated one. */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Paths probes call every few seconds: they get an id and are counted in metrics, but have no access-log line. */
const QUIET_PATHS: readonly string[] = ['/api/v1/health', '/api/v1/ready', '/metrics'];

interface RequestContext {
  requestId: string;
}

const contexts = new AsyncLocalStorage<RequestContext>();
/** The context of each request, so a middleware can re-enter it where a body parser has left it (see {@link restoreRequestContext}). */
const byRequest = new WeakMap<object, RequestContext>();

/** The id of the request being handled, or undefined outside a request. */
export function currentRequestId(): string | undefined {
  return contexts.getStore()?.requestId;
}

/** The request id to use for an incoming header value: the value when it is well formed, else a new id. */
export function requestIdFrom(header: string | string[] | undefined): string {
  return typeof header === 'string' && REQUEST_ID_PATTERN.test(header) ? header : randomUUID();
}

/**
 * The one JSON-to-stdout log writer (spine logging convention): one line per entry, `{level, msg, error?}`,
 * with `requestId` added when called inside a request. Outside a request the line is what it always was.
 */
export function logLine(level: 'info' | 'warn' | 'error', msg: string, err?: unknown, fields?: Record<string, unknown>): void {
  console.log(jsonLine(level, msg, err, fields));
}

/** The text of one log line, for a caller that must write it with another console method (`console.warn`). */
export function jsonLine(level: 'info' | 'warn' | 'error', msg: string, err?: unknown, fields?: Record<string, unknown>): string {
  const entry: Record<string, unknown> = { level, msg };
  const requestId = currentRequestId();
  if (requestId !== undefined) entry['requestId'] = requestId;
  if (fields) Object.assign(entry, fields);
  if (err !== undefined) {
    entry['error'] = err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err);
  }
  return JSON.stringify(entry);
}

/** What is known about a request once its response has finished. */
export interface FinishedRequest {
  requestId: string;
  method: string;
  /** The Express route pattern (`/api/v1/zones/:zoneId`), or `unmatched`. */
  route: string;
  status: number;
  durationMs: number;
}

/**
 * Remembers the route pattern a request matched, at the moment Express sets `req.route`: the router's
 * mount path is only known then (an error unwinds the routers before the response, which empties it).
 * The last route to match wins. `unmatched` until one does.
 */
function trackRoute(req: express.Request): () => string {
  let current: unknown;
  let pattern = 'unmatched';
  Object.defineProperty(req, 'route', {
    configurable: true,
    get: () => current,
    set: (route: { path?: unknown } | undefined) => {
      current = route;
      if (route?.path === undefined) return;
      const full = `${req.baseUrl}${typeof route.path === 'string' ? route.path : String(route.path)}`;
      pattern = full.length > 1 && full.endsWith('/') ? full.slice(0, -1) : full;
    },
  });
  return () => pattern;
}

/**
 * Gives every request an id (the proxy's `X-Request-Id` when well formed, else generated), sets it on the
 * response, runs the rest of the request inside its context so every log line carries it, and calls
 * `onFinish` when the response is done (or the connection closed under it). The access-log line is written there unless the path is a probe.
 * Never logs the query string, `Authorization` or a token: only the method and the route pattern.
 */
export function requestContext(onFinish?: (request: FinishedRequest) => void): express.RequestHandler {
  return (req, res, next) => {
    const requestId = requestIdFrom(req.headers['x-request-id']);
    res.setHeader(REQUEST_ID_HEADER, requestId);
    const started = process.hrtime.bigint();
    // Read now: inside a router, req.path is relative to the mount by the time the response is done.
    const quiet = QUIET_PATHS.includes(req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path);
    const route = trackRoute(req);
    const context = { requestId };
    byRequest.set(req, context);
    contexts.run(context, () => {
      res.once('close', () => {
        const finished: FinishedRequest = {
          requestId,
          method: req.method,
          route: route(),
          status: res.statusCode,
          durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100,
        };
        if (!quiet) {
          logLine('info', 'request', undefined, {
            requestId,
            method: finished.method,
            route: finished.route,
            status: finished.status,
            durationMs: finished.durationMs,
          });
        }
        onFinish?.(finished);
      });
      next();
    });
  };
}

/**
 * Mounted after the body parsers: a parser resumes the chain from the request stream's `end` event, which
 * runs outside the context {@link requestContext} opened, so a request with a body would lose its id in
 * every later log line. This re-enters the context stored for the request.
 */
export const restoreRequestContext: express.RequestHandler = (req, _res, next) => {
  const context = byRequest.get(req);
  if (context === undefined || contexts.getStore() === context) next();
  else contexts.run(context, next);
};
