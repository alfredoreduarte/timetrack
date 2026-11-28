import type { Server } from "http";
import { logger } from "./utils/logger";

/**
 * The SIGTERM/SIGINT handler: stop background jobs, release the database,
 * then close the HTTP server and exit. A failed disconnect is logged, never
 * fatal: Prisma rejects $disconnect() when the last query it was sent was
 * one it refused (e.g. an id with an unpaired surrogate), and that must not
 * skip the close.
 */
export function gracefulShutdown(deps: {
  signal: string;
  httpServer: Pick<Server, "close">;
  stopJobs: () => void;
  disconnect: () => Promise<void>;
  exit: (code: number) => void;
}): () => Promise<void> {
  return async () => {
    logger.info(`${deps.signal} received, shutting down gracefully`);
    deps.stopJobs();
    await deps.disconnect().catch((e: unknown) => {
      logger.warn("Database disconnect failed during shutdown", { error: e instanceof Error ? e.message : String(e) });
    });
    deps.httpServer.close(() => {
      logger.info("Process terminated");
      deps.exit(0);
    });
  };
}
