import { gracefulShutdown } from "../shutdown";
import { prisma } from "../utils/database";
import { disconnect } from "../test/helpers";

afterAll(disconnect);

function fakes(disconnectImpl: () => Promise<void>) {
  const calls: string[] = [];
  const handler = gracefulShutdown({
    signal: "SIGTERM",
    httpServer: { close: ((cb?: () => void) => { calls.push("close"); cb?.(); }) as never },
    stopJobs: () => calls.push("stopJobs"),
    disconnect: async () => {
      calls.push("disconnect");
      await disconnectImpl();
    },
    exit: (code) => calls.push(`exit ${code}`),
  });
  return { calls, handler };
}

describe("graceful shutdown", () => {
  it("stops jobs, disconnects, closes and exits 0", async () => {
    const { calls, handler } = fakes(async () => undefined);
    await handler();
    expect(calls).toEqual(["stopJobs", "disconnect", "close", "exit 0"]);
  });

  it("still closes and exits 0 when the disconnect fails", async () => {
    const { calls, handler } = fakes(async () => {
      throw new Error("boom");
    });
    await handler();
    expect(calls).toEqual(["stopJobs", "disconnect", "close", "exit 0"]);
  });

  it("survives Prisma's real failure after a refused query", async () => {
    // The last query Prisma was sent is one it refuses: its $disconnect() then rejects.
    await prisma.user.findFirst({ where: { id: "\uD800" } }).catch(() => undefined);
    const rejected = await prisma.$disconnect().then(() => false, () => true);
    // Set it up again for the shutdown itself.
    await prisma.user.findFirst({ where: { id: "\uD800" } }).catch(() => undefined);
    const { calls, handler } = fakes(() => prisma.$disconnect());
    await handler();
    expect(calls).toEqual(["stopJobs", "disconnect", "close", "exit 0"]);
    expect(rejected).toBe(true); // the failure this guards against is real
    await prisma.user.count(); // reconnects, and clears it for afterAll
  });
});
