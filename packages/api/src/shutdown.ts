import type { Server } from "http";
import winston from "winston";
import { logger } from "./utils/logger";

/** Docker sends SIGKILL 10 s after SIGTERM: leave time to disconnect and flush. */
const DRAIN_MS = 8000;
const DISCONNECT_MS = 1000;

/**
 * The SIGTERM/SIGINT handler, in order: stop background jobs; stop taking
 * requests and let the ones in flight finish (up to drainMs, then drop the
 * connections still open); release the database; flush the logs; exit 0.
 * The database goes after the requests, so none loses its transaction.
 * A failed disconnect is logged, never fatal: Prisma rejects $disconnect()
 * while the last query it was sent is one it refused (e.g. an id with an
 * unpaired surrogate). It is also given at most disconnectMs: after a forced
 * drain it would wait for the abandoned request's query, and Postgres rolls
 * back what an exit leaves open. A second signal while shutting down does
 * nothing.
 */
export function gracefulShutdown(deps: {
  stopJobs: () => void;
  /** Stops accepting connections; resolves once the ones in flight are done. */
  closeServer: () => Promise<void>;
  /** Drops the connections still open after drainMs. */
  forceClose: () => void;
  disconnect: () => Promise<void>;
  flushLogs: () => Promise<void>;
  exit: (code: number) => void;
  drainMs?: number;
  disconnectMs?: number;
}): (signal: string) => Promise<void> {
  let started = false;
  return async (signal) => {
    if (started) return;
    started = true;
    logger.info(`${signal} received, shutting down gracefully`);
    deps.stopJobs();

    const drainMs = deps.drainMs ?? DRAIN_MS;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), drainMs);
    });
    const drained = deps.closeServer().then(
      () => false,
      () => false
    );
    if (await Promise.race([drained, timedOut])) {
      logger.warn(`Connections still open after ${drainMs} ms; closing them`);
      deps.forceClose();
    }
    clearTimeout(timer);

    let disconnectTimer: NodeJS.Timeout | undefined;
    const disconnectMs = deps.disconnectMs ?? DISCONNECT_MS;
    await Promise.race([
      deps.disconnect().catch((e: unknown) => {
        logger.warn("Database disconnect failed during shutdown", { error: e instanceof Error ? e.message : String(e) });
      }),
      new Promise<void>((resolve) => {
        disconnectTimer = setTimeout(() => {
          logger.warn(`Database disconnect still waiting after ${disconnectMs} ms; exiting anyway`);
          resolve();
        }, disconnectMs);
      }),
    ]);
    clearTimeout(disconnectTimer);
    logger.info("Process terminated");
    await deps.flushLogs().catch(() => undefined);
    deps.exit(0);
  };
}

/**
 * Resolves once every file transport has written what it was given, or after
 * timeoutMs (winston writes asynchronously, and process.exit would drop the
 * rest). Ending the logger doesn't end its file streams, so each transport
 * is closed once it has taken every entry, and its file stream closes once
 * all of that is on disk. Entries logged afterwards (by work still finishing
 * during the exit) are dropped rather than thrown.
 */
export function flushLogger(target: winston.Logger, timeoutMs = 1000): Promise<void> {
  const files = target.transports.filter((t) => t instanceof winston.transports.File);
  const written = files.map(
    (file) =>
      new Promise<void>((resolve) => {
        const internal = file as unknown as { _dest?: NodeJS.EventEmitter; close?: () => void };
        file.once("finish", () => {
          const watch = () => {
            if (internal._dest) internal._dest.once("close", () => resolve());
            else resolve();
          };
          // Still opening the file: its stream exists once it is open.
          if (internal._dest) watch();
          else file.once("open", watch);
          internal.close?.();
        });
      })
  );
  // A write after end() is an error: drop it instead of throwing in the caller.
  target.on("error", () => undefined);
  target.end();
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    Promise.all(written).then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** gracefulShutdown for the API's HTTP server and its socket.io server. */
export function serverShutdown(opts: {
  httpServer: Server;
  io: { close: (done?: (err?: Error) => void) => unknown };
  stopJobs: () => void;
  disconnect: () => Promise<void>;
  exit: (code: number) => void;
  drainMs?: number;
  flushLogs?: () => Promise<void>;
}): (signal: string) => Promise<void> {
  let sweep: NodeJS.Timeout | undefined;
  return gracefulShutdown({
    stopJobs: opts.stopJobs,
    // socket.io drops its clients (live boards hold websockets open) and
    // then closes the HTTP server, which waits for requests in flight.
    // Keep-alive connections are closed as they go idle, including those
    // whose request was still running (the server would otherwise keep
    // them for its keep-alive timeout).
    closeServer: () =>
      new Promise<void>((resolve) => {
        opts.httpServer.closeIdleConnections();
        sweep = setInterval(() => opts.httpServer.closeIdleConnections(), 100);
        opts.io.close(() => {
          clearInterval(sweep);
          resolve();
        });
      }),
    forceClose: () => {
      clearInterval(sweep);
      opts.httpServer.closeAllConnections();
    },
    disconnect: opts.disconnect,
    flushLogs: opts.flushLogs ?? (() => flushLogger(logger)),
    exit: opts.exit,
    drainMs: opts.drainMs,
  });
}
