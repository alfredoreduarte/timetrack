import { currentCost, PRICING_VERSION } from "../billing/pricing";
import { prisma } from "../utils/database";
import { logger } from "../utils/logger";

const BATCH = 200;
const DEFAULT_INTERVAL_MS = 3600_000;

type StaleRow = { id: string; usage: unknown; costUsd: number | null; costPricedAs: string | null; startedAt: Date; updatedAt: Date };

/** Stores one timer's cost at the current prices, unless it changed since `r` was read. Returns 1 if written. */
export function repriceRow(r: StaleRow): Promise<number> {
  return prisma.$executeRaw`
    UPDATE timers SET cost_usd = ${currentCost(r)}, cost_priced_as = ${PRICING_VERSION}
    WHERE id = ${r.id} AND updated_at = ${r.updatedAt} AND cost_priced_as IS DISTINCT FROM ${PRICING_VERSION}`;
}

/**
 * Stores every timer's AI cost at the current prices (PRICING_VERSION) once
 * they change, so reads stay a plain column read; until then, reads price
 * those timers themselves. Each timer is visited once per run, and written
 * only if it didn't change meanwhile (a usage report re-prices it itself).
 */
export async function repriceStaleCosts(): Promise<number> {
  let repriced = 0;
  let after = "";
  for (;;) {
    const rows = await prisma.$queryRaw<StaleRow[]>`
      SELECT id, usage, cost_usd AS "costUsd", cost_priced_as AS "costPricedAs", started_at AS "startedAt",
        updated_at AS "updatedAt"
      FROM timers
      WHERE usage IS NOT NULL AND cost_priced_as IS DISTINCT FROM ${PRICING_VERSION} AND id > ${after}
      ORDER BY id
      LIMIT ${BATCH}`;
    if (rows.length === 0) return repriced;
    for (const r of rows) repriced += await repriceRow(r);
    after = rows[rows.length - 1].id;
  }
}

/** Runs repriceStaleCosts now and then hourly (cheap when nothing is stale). */
export function startCostRepricer(intervalMs = DEFAULT_INTERVAL_MS): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const n = await repriceStaleCosts();
      if (n > 0) logger.info(`Repriced the AI cost of ${n} timer(s) (${PRICING_VERSION})`);
    } catch (e) {
      logger.error("Cost repricer failed", { error: e instanceof Error ? e.message : String(e) });
    } finally {
      running = false;
    }
  };
  void tick();
  const handle = setInterval(tick, intervalMs);
  handle.unref();
  return () => clearInterval(handle);
}
