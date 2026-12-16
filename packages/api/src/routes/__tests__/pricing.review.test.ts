import { prisma } from "../../utils/database";
import { api, resetDb, createUser, createProject, disconnect } from "../../test/helpers";
import { PRICING_AS_OF, PRICING_VERSION } from "../../billing/pricing";
import { repriceRow, repriceStaleCosts } from "../../jobs/repriceCosts";

beforeEach(resetDb);
afterAll(disconnect);

const span: [string, string] = ["2026-03-02T09:00:00Z", "2026-03-02T09:20:00Z"];
const RANGE = "startDate=2026-03-01T00:00:00Z&endDate=2026-03-08T00:00:00Z&format=json";

describe("pricing review: Codex imports from older importers", () => {
  const codexUsage = { "gpt-6.1-terra": { inputTokens: 200_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 100_000, outputTokens: 50_000 } };
  const importOne = (auth: Record<string, string>, sessionKey: string, agent: string, usageVersion?: number) =>
    api()
      .post("/agent-sessions/import")
      .set(auth)
      .send({ ...(usageVersion ? { usageVersion } : {}), sessions: [{ sessionKey, agent, spans: [span], usage: codexUsage }] });

  it("takes double-counted cache writes out of a legacy Codex payload's input", async () => {
    const { auth } = await createUser();
    expect((await importOne(auth, "legacy", "codex")).status).toBe(200);
    const t = await prisma.timer.findFirstOrThrow({ where: { sessionKey: "legacy" } });
    expect((t.usage as Record<string, { inputTokens: number }>)["gpt-6.1-terra"].inputTokens).toBe(100_000);
    // 0.1 + 0.05 + 0.125 + 0.25
    expect(t.costUsd).toBeCloseTo(0.525);
  });

  it("keeps a current importer's Codex payload and other agents' payloads as sent", async () => {
    const { auth } = await createUser();
    await importOne(auth, "current", "codex", 2);
    await importOne(auth, "claude", "claude_code");
    for (const key of ["current", "claude"]) {
      const t = await prisma.timer.findFirstOrThrow({ where: { sessionKey: key } });
      expect((t.usage as Record<string, { inputTokens: number }>)["gpt-6.1-terra"].inputTokens).toBe(200_000);
    }
  });
});

describe("pricing review: costs follow today's price table", () => {
  it("prices a timer's stored usage on read, so the sheet matches its pricing date", async () => {
    const { user, auth } = await createUser();
    const p = await createProject(user.id, { name: "Acme", hourlyRate: 100, includeAiCosts: true });
    const usage = { "claude-fable-5-2": { inputTokens: 200_000, outputTokens: 300_000, cacheReadTokens: 40_000_000, cacheWriteTokens: 2_000_000 } };
    await api()
      .post("/agent-sessions/import")
      .set(auth)
      .send({ usageVersion: 2, sessions: [{ sessionKey: "fable", agent: "claude_code", projectId: p.id, spans: [span], usage }] });
    const timer = await prisma.timer.findFirstOrThrow({ where: { sessionKey: "fable" } });
    // A cost stored under an older table (Fable 5.2 priced as Fable 5).
    await prisma.timer.update({ where: { id: timer.id }, data: { costUsd: 82, costPricedAs: null } });

    // 1.6 + 12 + 8 + 20
    const view = await api().get(`/timers/${timer.id}`).set(auth);
    expect(view.body.timer.costUsd).toBeCloseTo(41.6);
    const sheet = (await api().get(`/reports/timesheet?${RANGE}`).set(auth)).body.timesheet;
    expect(sheet.projects[0].costs.map((c: { costUsd: number }) => c.costUsd)).toEqual([41.6]);
  });

  it("shows a cost line for usage priced after it was stored, and none for usage with no price", async () => {
    const { user, auth } = await createUser();
    const p = await createProject(user.id, { name: "Acme", hourlyRate: 100, includeAiCosts: true });
    const send = (sessionKey: string, model: string) =>
      api()
        .post("/agent-sessions/import")
        .set(auth)
        .send({ usageVersion: 2, sessions: [{ sessionKey, agent: "codex", projectId: p.id, spans: [span], usage: { [model]: { inputTokens: 1_000_000 } } }] });
    await send("priced", "gpt-5.4");
    await send("unpriced", "gpt-5.1-codex-mini");
    // Stored before this table priced OpenAI models.
    await prisma.timer.updateMany({ data: { costUsd: 0, costPricedAs: null } });
    const sheet = (await api().get(`/reports/timesheet?${RANGE}`).set(auth)).body.timesheet;
    expect(sheet.projects[0].costs.map((c: { costUsd: number }) => c.costUsd)).toEqual([2.5]);
  });
});

describe("pricing review: long-lived cache writes", () => {
  it("takes 1-hour cache writes in a usage report and prices them at 2x input", async () => {
    const { auth } = await createUser();
    const t = await api().post("/timers").set(auth).send({});
    const res = await api()
      .post(`/timers/${t.body.timer.id}/usage`)
      .set(auth)
      .send({ usage: { "claude-opus-5-5": { cacheWriteTokens: 1_000_000, cacheWriteLongTokens: 1_000_000 } } });
    expect(res.status).toBe(200);
    // 5 + 8
    expect(res.body.costUsd).toBeCloseTo(13);
    expect((await api().post(`/timers/${t.body.timer.id}/usage`).set(auth).send({ usage: { x: { cacheWriteLongTokens: -1 } } })).status).toBe(400);
  });
});

describe("pricing review: importers learn the usage format", () => {
  it("tells an importer which usage format imports take", async () => {
    const { auth } = await createUser();
    const res = await api().get("/agent-sessions/import").set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ usageVersion: 2 });
    expect((await api().get("/agent-sessions/import")).status).toBe(401);
  });
});

describe("pricing review: price changes apply from their date", () => {
  it("prices a session by the prices in force when it started, and says which table on every format", async () => {
    const { user, auth } = await createUser();
    const p = await createProject(user.id, { name: "Acme", hourlyRate: 100, includeAiCosts: true });
    const usage = { "gpt-6.2-sol-ultrafast": { inputTokens: 1_000_000 } };
    await api()
      .post("/agent-sessions/import")
      .set(auth)
      .send({ usageVersion: 2, sessions: [{ sessionKey: "ultra", agent: "codex", projectId: p.id, spans: [span], usage }] });
    const timer = await prisma.timer.findFirstOrThrow({ where: { sessionKey: "ultra" } });
    // Promotional 3x before 2027-03-01
    expect((await api().get(`/timers/${timer.id}`).set(auth)).body.timer.costUsd).toBeCloseTo(6);
    const md = await api().get("/reports/timesheet?startDate=2026-03-01T00:00:00Z&endDate=2026-03-08T00:00:00Z&format=markdown").set(auth);
    expect(md.text).toContain(`API-equivalent list prices (as of ${PRICING_AS_OF})`);
    const csv = await api().get("/reports/timesheet?startDate=2026-03-01T00:00:00Z&endDate=2026-03-08T00:00:00Z&format=csv").set(auth);
    expect(csv.text).toContain(`API-equivalent list prices as of ${PRICING_AS_OF}`);
    // A session that started after the promotion ended: 6x
    await prisma.timer.update({ where: { id: timer.id }, data: { startedAt: new Date("2027-03-02T00:00:00Z"), costPricedAs: null } });
    expect((await api().get(`/timers/${timer.id}`).set(auth)).body.timer.costUsd).toBeCloseTo(12);
  });
});

describe("pricing review: stored costs follow the prices", () => {
  it("stores the prices a cost was computed with, and reprices the rest once", async () => {
    const { auth } = await createUser();
    const usage = { "claude-sonnet-5-5": { cacheReadTokens: 10_000_000 } };
    await api()
      .post("/agent-sessions/import")
      .set(auth)
      .send({ usageVersion: 2, sessions: [{ sessionKey: "fresh", agent: "claude_code", spans: [span], usage }, { sessionKey: "stale", agent: "claude_code", spans: [span], usage }] });
    const fresh = await prisma.timer.findFirstOrThrow({ where: { sessionKey: "fresh" } });
    expect(fresh.costPricedAs).toBe(PRICING_VERSION);
    expect(fresh.costUsd).toBeCloseTo(1); // $0.10 cache reads
    // Stored under the old table (Sonnet 5.5 cache reads at $0.20)
    await prisma.timer.updateMany({ where: { sessionKey: "stale" }, data: { costUsd: 2, costPricedAs: "2026-10-06:old" } });
    expect(await repriceStaleCosts()).toBe(1);
    const stale = await prisma.timer.findFirstOrThrow({ where: { sessionKey: "stale" } });
    expect(stale.costUsd).toBeCloseTo(1);
    expect(stale.costPricedAs).toBe(PRICING_VERSION);
    expect(await repriceStaleCosts()).toBe(0);
  });

  it("doesn't overwrite a timer that changed after the repricer read it", async () => {
    const { auth } = await createUser();
    const t = await api().post("/timers").set(auth).send({});
    const id = t.body.timer.id;
    await api().post(`/timers/${id}/usage`).set(auth).send({ usage: { "claude-opus-5-5": { inputTokens: 1_000_000 } } });
    await prisma.timer.update({ where: { id }, data: { costUsd: 99, costPricedAs: null } });
    const read = await prisma.timer.findUniqueOrThrow({ where: { id } });
    // An edit that leaves the cost stale lands between the read and the write:
    // the row is left for the next run.
    await prisma.timer.update({ where: { id }, data: { description: "renamed" } });
    expect(await repriceRow(read)).toBe(0);
    expect(await prisma.timer.findUniqueOrThrow({ where: { id } })).toMatchObject({ costUsd: 99, costPricedAs: null });
    // A usage report meanwhile prices it itself.
    const again = await prisma.timer.findUniqueOrThrow({ where: { id } });
    await api().post(`/timers/${id}/usage`).set(auth).send({ usage: { "claude-opus-5-5": { inputTokens: 2_000_000 } } });
    expect(await repriceRow(again)).toBe(0);
    expect(await prisma.timer.findUniqueOrThrow({ where: { id } })).toMatchObject({ costUsd: 8, costPricedAs: PRICING_VERSION });
    // Unchanged since read: written.
    await prisma.timer.update({ where: { id }, data: { costUsd: 99, costPricedAs: null } });
    expect(await repriceRow(await prisma.timer.findUniqueOrThrow({ where: { id } }))).toBe(1);
    expect(await prisma.timer.findUniqueOrThrow({ where: { id } })).toMatchObject({ costUsd: 8, costPricedAs: PRICING_VERSION });
  });
});
