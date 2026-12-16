import { createApp } from "./app";
import { logger } from "./utils/logger";
import { prisma } from "./utils/database";
import { startIdleSweeper } from "./jobs/idleSweeper";
import { startCostRepricer } from "./jobs/repriceCosts";
import { serverShutdown } from "./shutdown";

const { httpServer, io } = createApp();

const PORT = process.env.PORT || 3011;

const stopIdleSweeper = startIdleSweeper();
const stopCostRepricer = startCostRepricer();

const shutdown = serverShutdown({
  httpServer,
  io,
  stopJobs: () => {
    stopIdleSweeper();
    stopCostRepricer();
  },
  disconnect: () => prisma.$disconnect(),
  exit: (code) => process.exit(code),
});

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

httpServer.listen(PORT, () => {
  logger.info(`🚀 Server running on port ${PORT}`);
  logger.info(
    `📚 API Documentation available at http://localhost:${PORT}/api-docs`
  );
  logger.info(`🏥 Health check available at http://localhost:${PORT}/health`);
});

export { io };
