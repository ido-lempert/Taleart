import type { Server } from 'node:http';

/** How long the API has to finish requests in progress once it is told to stop (spine AD-25). */
export const SHUTDOWN_DEADLINE_MS = 20_000;

export interface ShutdownOptions {
  server: Pick<Server, 'close' | 'closeIdleConnections'>;
  /** Ends the open MCP SSE streams, which never finish on their own and would hold `server.close` open. */
  closeStreams: () => void;
  /** Flushes buffered analytics events; runs on both paths. */
  flush: () => Promise<void>;
  /** Releases the database pool; runs only after a clean stop. */
  release: () => Promise<void>;
  log: (level: 'info' | 'warn' | 'error', msg: string, err?: unknown) => void;
  exit: (code: number) => void;
  deadlineMs?: number;
}

/**
 * The shutdown sequence: stop accepting, close the open MCP streams, let the requests in progress finish
 * (within the deadline), then flush, release the pool and exit 0. Past the deadline it flushes and exits 1.
 * Called once per process; a second call does nothing.
 */
export function createShutdown(options: ShutdownOptions): (signal: string) => Promise<void> {
  const { server, closeStreams, flush, release, log, exit, deadlineMs = SHUTDOWN_DEADLINE_MS } = options;
  let stopping = false;
  return async (signal) => {
    if (stopping) return;
    stopping = true;
    log('info', `Stopping on ${signal}`);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // The streams end first; their sockets become idle a moment later, so idle connections are
    // closed again until the server is closed, rather than waiting out the keep-alive timeout.
    closeStreams();
    server.closeIdleConnections();
    const idle = setInterval(() => server.closeIdleConnections(), 100);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), deadlineMs);
      timer.unref();
    });
    const outcome = await Promise.race([closed.then(() => 'stopped' as const), deadline]);
    clearInterval(idle);
    clearTimeout(timer);
    if (outcome === 'deadline') {
      log('error', `Shutdown deadline of ${deadlineMs} ms passed; exiting with work in progress`);
      await flush().catch((err) => log('error', 'analytics event flush failed', err));
      exit(1);
      return;
    }
    await flush();
    await release();
    exit(0);
  };
}
