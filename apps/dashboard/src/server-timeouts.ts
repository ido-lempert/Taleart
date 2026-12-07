import type { Server } from 'node:http';

// The same values as apps/api/src/server-timeouts.ts: change both together.

/**
 * How long an idle connection is kept. A proxy in front (a load balancer, Caddy) reuses idle connections and must be
 * the side that closes them: a request sent on a connection the server is closing fails with 502. Above the idle times of
 * Caddy's reverse proxy (120 s), the AWS Application Load Balancer (60 s by default) and the one the AWS scale
 * blueprint sets (125 s); Node's own default is 5 s.
 */
export const KEEP_ALIVE_TIMEOUT_MS = 130_000;

/** How long a request's headers may take to arrive: above the keep-alive time. */
export const HEADERS_TIMEOUT_MS = 135_000;

export function keepIdleConnectionsOpen(server: Pick<Server, 'keepAliveTimeout' | 'headersTimeout'>): void {
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
}
