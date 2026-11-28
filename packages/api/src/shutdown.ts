import net from "net";
import type { RequestListener, Server } from "http";
import type { Duplex } from "stream";
import winston from "winston";
import { logger } from "./utils/logger";

/**
 * Docker sends SIGKILL 10 s after SIGTERM: the drain, the disconnect and the
 * log flush (1 s) together stay under that, with room to spare.
 */
const DRAIN_MS = 7500;
const DISCONNECT_MS = 1000;
/**
 * How long websocket clients get to answer socket.io's close frame, and new
 * connections to send the request they were opened for.
 */
const GRACE_MS = 500;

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

/**
 * gracefulShutdown for the API's HTTP server and its socket.io server. Call
 * it at startup, after socket.io is attached and before the server listens:
 * it keeps track of connections, and every request goes through it first.
 */
export function serverShutdown(opts: {
  httpServer: Server;
  /** socket.io's engine, which holds the realtime clients' connections. */
  io: { engine: { close: () => unknown } };
  stopJobs: () => void;
  disconnect: () => Promise<void>;
  exit: (code: number) => void;
  drainMs?: number;
  graceMs?: number;
  flushLogs?: () => Promise<void>;
}): (signal: string) => Promise<void> {
  const { httpServer } = opts;
  let closing = false;
  type Connection = {
    /** Responses not yet fully handed to the OS (more than one if pipelined). */
    open: number;
    /** Has carried a request: a new connection hasn't, though one is coming. */
    served: boolean;
    /** Taken over by engine.io (a websocket): the HTTP server can't close it. */
    upgraded: boolean;
  };
  const connections = new Map<Duplex, Connection>();
  // An idle connection is half-closed: end() sends what is still buffered,
  // then a FIN, and the connection closes once the client closes its side.
  const endIfIdle = (socket: Duplex, c: Connection) => {
    if (closing && c.served && c.open === 0 && !c.upgraded && !socket.destroyed) socket.end();
  };
  httpServer.on("connection", (socket: Duplex) => {
    connections.set(socket, { open: 0, served: false, upgraded: false });
    socket.once("close", () => connections.delete(socket));
  });
  const app = httpServer.listeners("request") as RequestListener[];
  httpServer.removeAllListeners("request");
  httpServer.on("request", (req, res) => {
    const socket = req.socket;
    // A request that reached a connection after it was half-closed (sent as
    // the FIN went out) can't be answered: running it would apply it with no
    // reply, so it is dropped unread, as if it had never arrived, and the
    // client, seeing the connection close, can send it again.
    if (closing && socket.writableEnded) {
      req.resume();
      return;
    }
    let c = connections.get(socket);
    if (!c) connections.set(socket, (c = { open: 0, served: false, upgraded: false }));
    const conn = c;
    conn.served = true;
    conn.open++;
    let done = false;
    // "finish" comes once the whole response is with the OS (Node's own
    // handler, which hands the connection to a pipelined response, runs
    // first); "close" alone if it was cut.
    const settle = () => {
      if (done) return;
      done = true;
      conn.open--;
      endIfIdle(socket, conn);
    };
    res.once("finish", settle);
    res.once("close", settle);
    for (const listener of app) listener.call(httpServer, req, res);
  });
  httpServer.on("upgrade", (_req, socket: Duplex) => {
    const c = connections.get(socket);
    if (c) c.upgraded = true;
    // engine.io leaves an upgrade it doesn't serve (any path but /socket.io/)
    // without an error listener for a second before closing it: a reset in
    // that second would be an uncaught error and take the process down.
    socket.on("error", () => undefined);
  });
  let graceTimer: NodeJS.Timeout | undefined;
  return gracefulShutdown({
    stopJobs: opts.stopJobs,
    // Stop taking connections and wait for every open one to end. This is
    // net.Server's close, not http.Server's (or io.close(), which calls it):
    // since Node 19 that one first destroys "idle" connections, and a
    // response that end() was called on but that is still being written
    // counts as idle, so it would be cut. Instead, connections are ended
    // once they owe no response: idle keep-alive ones now, busy ones when
    // their last response is out, and new ones (behind nginx, every request
    // in flight is on one) after answering the request they were opened
    // for. socket.io's engine sends its clients a close frame. After graceMs,
    // websockets that haven't answered (a laptop with its lid shut) are
    // dropped, and new connections still silent (a browser's preconnect)
    // are ended.
    closeServer: () =>
      new Promise<void>((resolve) => {
        closing = true;
        net.Server.prototype.close.call(httpServer, () => {
          clearTimeout(graceTimer);
          resolve();
        });
        opts.io.engine.close();
        for (const [socket, c] of connections) endIfIdle(socket, c);
        graceTimer = setTimeout(() => {
          for (const [socket, c] of connections) {
            if (c.upgraded) socket.destroy();
            else if (!c.served && !socket.destroyed) socket.end();
          }
        }, opts.graceMs ?? GRACE_MS);
      }),
    forceClose: () => {
      clearTimeout(graceTimer);
      for (const socket of connections.keys()) socket.destroy();
    },
    disconnect: opts.disconnect,
    flushLogs: opts.flushLogs ?? (() => flushLogger(logger)),
    exit: opts.exit,
    drainMs: opts.drainMs,
  });
}
