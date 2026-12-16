import { billProject, effectiveRate, unionMs, BillingPolicy, BillableEntry } from "../engine";
import { localDateKey, midnightsBetween, startOfLocalDay } from "../time";
import { currentCost, estimateCost, MODEL_PRICES, PRICE_CHANGES, PRICING_VERSION, priceForModel } from "../pricing";

const T0 = Date.UTC(2026, 2, 2, 9, 0, 0); // Mon 2026-03-02 09:00Z
const at = (min: number) => new Date(T0 + min * 60_000);
const entry = (id: string, from: number, to: number, rate: number | null, isAi = true): BillableEntry => ({
  id,
  start: at(from),
  end: at(to),
  rate,
  isAi,
});
const policy = (p: Partial<BillingPolicy> = {}): BillingPolicy => ({
  overlapMode: "dedupe",
  agentHourlyRate: null,
  includeAiCosts: false,
  aiCostMarkupPercent: 0,
  ...p,
});
const H = 3_600_000;

describe("billing engine — the plan's worked example", () => {
  // Three agents on one project between 09:00 and 11:00:
  // A 09:00–10:30, B 09:30–10:00, C 10:15–11:00 → summed 2h45, wall-clock 2h.
  const agents = [entry("A", 0, 90, 100), entry("B", 30, 60, 100), entry("C", 75, 120, 100)];

  it("dedupe bills wall-clock time once", () => {
    const r = billProject(agents, policy(), "UTC");
    expect(r.wallClockMs).toBe(2 * H);
    expect(r.trackedMs).toBe(2.75 * H);
    expect(r.billedMs).toBe(2 * H);
    expect(r.amount).toBeCloseTo(200);
  });

  it("sum bills every agent in full", () => {
    const r = billProject(agents, policy({ overlapMode: "sum" }), "UTC");
    expect(r.billedMs).toBe(2.75 * H);
    expect(r.amount).toBeCloseTo(275);
  });
});

describe("billing engine — rates and attribution", () => {
  it("bills overlapping time at the highest effective rate", () => {
    const r = billProject([entry("cheap", 0, 60, 50), entry("pricey", 30, 90, 200)], policy(), "UTC");
    // 0–30 cheap (25), 30–90 pricey (200)
    expect(r.amount).toBeCloseTo(25 + 200);
    expect(r.allocations.get("cheap")!.get("2026-03-02")).toMatchObject({ trackedMs: H, billedMs: 0.5 * H });
    expect(r.allocations.get("pricey")!.get("2026-03-02")).toMatchObject({ trackedMs: H, billedMs: H });
  });

  it("prefers human work on equal rates, then earlier start", () => {
    const r = billProject([entry("agent", 0, 60, 100, true), entry("human", 0, 60, 100, false)], policy(), "UTC");
    expect(r.billedHumanMs).toBe(H);
    expect(r.billedAgentMs).toBe(0);
    const s = billProject([entry("late", 10, 60, 100), entry("early", 0, 60, 100)], policy(), "UTC");
    expect(s.allocations.get("early")!.get("2026-03-02")!.billedMs).toBe(H);
    expect(s.allocations.get("late")!.get("2026-03-02")!.billedMs).toBe(0);
  });

  it("applies a flat agent rate only to AI time; otherwise AI time bills at its own rate", () => {
    const p = policy({ agentHourlyRate: 40 });
    expect(effectiveRate({ rate: 100, isAi: true }, p)).toBe(40);
    expect(effectiveRate({ rate: 100, isAi: false }, p)).toBe(100);
    expect(effectiveRate({ rate: 100, isAi: true }, policy())).toBe(100);
    expect(effectiveRate({ rate: 100, isAi: true }, policy({ agentHourlyRate: 0 }))).toBe(0);
    expect(effectiveRate({ rate: null, isAi: true }, policy())).toBe(0);
  });

  it("splits entries at local midnight in the requested timezone", () => {
    // 2026-03-02 22:00 → 2026-03-03 02:00 in UTC; São Paulo is UTC-3 → 19:00–23:00 same local day.
    const late = [{ id: "x", start: new Date(Date.UTC(2026, 2, 2, 22)), end: new Date(Date.UTC(2026, 2, 3, 2)), rate: 60, isAi: true }];
    const utc = billProject(late, policy(), "UTC");
    expect(Array.from(utc.allocations.get("x")!.entries()).map(([d, a]) => [d, a.billedMs])).toEqual([
      ["2026-03-02", 2 * H],
      ["2026-03-03", 2 * H],
    ]);
    const sp = billProject(late, policy(), "America/Sao_Paulo");
    expect(Array.from(sp.allocations.get("x")!.keys())).toEqual(["2026-03-02"]);
  });

  it("matches a brute-force minute-by-minute computation on random schedules", () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let trial = 0; trial < 40; trial++) {
      const n = 1 + Math.floor(rand() * 8);
      const es: BillableEntry[] = Array.from({ length: n }, (_, i) => {
        const s = Math.floor(rand() * 600);
        return entry(`e${i}`, s, s + 1 + Math.floor(rand() * 240), [50, 100, 150][Math.floor(rand() * 3)], rand() < 0.7);
      });
      const p = policy({ agentHourlyRate: [null, 80, 0][trial % 3] });
      const r = billProject(es, p, "Europe/Madrid");
      let wall = 0;
      let amount = 0;
      for (let m = 0; m < 900; m++) {
        const covering = es.filter((e) => e.start.getTime() <= at(m).getTime() && e.end.getTime() >= at(m + 1).getTime());
        if (covering.length === 0) continue;
        wall += 60_000;
        amount += Math.max(...covering.map((e) => effectiveRate(e, p))) / 60;
      }
      expect(r.wallClockMs).toBe(wall);
      expect(r.billedMs).toBe(wall);
      expect(r.amount).toBeCloseTo(amount, 6);
      expect(unionMs(es)).toBe(wall);
      const summed = billProject(es, { ...p, overlapMode: "sum" }, "Europe/Madrid");
      expect(summed.billedMs).toBe(es.reduce((s, e) => s + (e.end.getTime() - e.start.getTime()), 0));
      expect(summed.billedMs).toBeGreaterThanOrEqual(r.billedMs);
    }
  });

  it("stays fast when thousands of entries overlap (no per-slice scans)", () => {
    const base = Date.UTC(2026, 2, 1);
    const many = Array.from({ length: 20_000 }, (_, i) => ({
      id: `e${i}`,
      start: new Date(base + i * 60_000),
      end: new Date(base + i * 60_000 + 20 * 3600_000),
      rate: (i % 7) * 10,
      isAi: i % 2 === 0,
    }));
    for (const overlapMode of ["dedupe", "sum"] as const) {
      const t0 = Date.now();
      const bill = billProject(many, policy({ overlapMode }), "Europe/Madrid");
      expect(Date.now() - t0).toBeLessThan(2000); // quadratic took minutes
      expect(bill.trackedMs).toBe(20_000 * 20 * 3600_000);
    }
  });

  it("ignores zero-length entries and handles no entries", () => {
    expect(billProject([], policy(), "UTC").billedMs).toBe(0);
    expect(billProject([entry("z", 5, 5, 100)], policy(), "UTC").billedMs).toBe(0);
  });
});

describe("timezone helpers", () => {
  it("finds local midnights across a DST change", () => {
    // Europe/Madrid springs forward on 2026-03-29.
    const a = new Date(Date.UTC(2026, 2, 28, 12));
    const b = new Date(Date.UTC(2026, 2, 30, 12));
    const mids = midnightsBetween(a, b, "Europe/Madrid").map((d) => d.toISOString());
    expect(mids).toEqual(["2026-03-28T23:00:00.000Z", "2026-03-29T22:00:00.000Z"]);
    expect(startOfLocalDay(new Date("2026-03-29T12:00:00Z"), "Europe/Madrid").toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(localDateKey(new Date("2026-03-02T02:00:00Z"), "America/Sao_Paulo")).toBe("2026-03-01");
  });
});

describe("pricing", () => {
  // Before any dated price change takes effect.
  const TABLE_DATE = new Date("2026-12-15T00:00:00Z");
  it("resolves dated, suffixed and platform-prefixed model ids", () => {
    expect(priceForModel("claude-opus-5-5")).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWriteLong: 8 });
    expect(priceForModel("claude-sonnet-4-5-20250929")).toMatchObject({ input: 3 });
    expect(priceForModel("claude-opus-4-6[1m]")).toMatchObject({ input: 5 });
    expect(priceForModel("claude-opus-5-5[1m]-fast")).toBe(priceForModel("claude-opus-5-5-fast"));
    expect(priceForModel("anthropic.claude-haiku-4-5")).toMatchObject({ input: 1 });
    expect(priceForModel("us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toMatchObject({ input: 3 });
    expect(priceForModel("claude-opus-4-5@20251101")).toMatchObject({ input: 5 });
    expect(priceForModel("claude-opus-4-20250514")).toMatchObject({ input: 15 });
    expect(priceForModel(" Claude-Opus-4-1 ")).toMatchObject({ input: 15 });
    expect(priceForModel("gpt-5.4-2026-03-05")).toMatchObject({ input: 2.5 });
    expect(priceForModel("openai/gpt-5.4")).toMatchObject({ input: 2.5 });
    expect(priceForModel("us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0")).toMatchObject({ input: 3 });
    // Codex on Amazon Bedrock
    expect(priceForModel("openai.gpt-6.1-terra")).toMatchObject({ input: 1 });
    expect(priceForModel("us.openai.gpt-6.3-astra")).toMatchObject({ input: 8 });
    expect(priceForModel("global.openai.gpt-6-astra")).toMatchObject({ input: 10 });
    // opus-5 must not swallow opus-5-5
    expect(priceForModel("claude-opus-5")).toMatchObject({ input: 5 });
    expect(priceForModel("gpt-5")).toBeNull();
  });

  it("never prices a model as an older one whose id it extends", () => {
    expect(priceForModel("claude-fable-5-2")).toMatchObject({ input: 8, output: 40, cacheRead: 0.2 });
    expect(priceForModel("claude-sonnet-5-5")).toMatchObject({ input: 2, cacheRead: 0.1 });
    expect(priceForModel("gpt-5.4-mini")).toMatchObject({ input: 0.75 });
    for (const id of ["claude-fable-5-9", "claude-opus-4-9", "gpt-5.1-codex-mini", "gpt-5.1-codex-mini-fast", "gpt-5.4-turbo", "gpt-6.3-astra-x"]) {
      expect(priceForModel(id)).toBeNull();
    }
  });

  it("prices fast usage with no published fast price at the model's standard price", () => {
    expect(priceForModel("claude-opus-4-7-fast")).toBe(priceForModel("claude-opus-4-7"));
    expect(priceForModel("gpt-6-cyber-fast")).toBe(priceForModel("gpt-6-cyber"));
    // Flex and Ultrafast can cost less than Standard: never priced as it
    expect(priceForModel("gpt-6.3-astra-flex")).toBeNull();
    expect(priceForModel("gpt-5.6-sol-ultrafast")).toBeNull();
  });

  it("prices a tier after a snapshot id at the tier's price", () => {
    expect(priceForModel("gpt-5.4-2026-03-05-fast")).toBe(priceForModel("gpt-5.4-fast"));
    expect(priceForModel("gpt-5.4-fast-2026-03-05")).toBe(priceForModel("gpt-5.4-fast"));
    expect(priceForModel("claude-opus-4-8-20260801-fast")).toBe(priceForModel("claude-opus-4-8-fast"));
    expect(priceForModel("gpt-6-sol-2026-11-01-flex")).toBe(priceForModel("gpt-6-sol-flex"));
  });

  it("prices Claude fast mode and OpenAI's Fast tier at their published premiums", () => {
    expect(priceForModel("claude-opus-5-5-fast")).toEqual({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, cacheWriteLong: 16 });
    expect(priceForModel("claude-fable-5-2-fast")).toEqual({ input: 16, output: 80, cacheRead: 0.4, cacheWrite: 20, cacheWriteLong: 32 });
    expect(priceForModel("claude-opus-5-fast")).toMatchObject({ input: 10, cacheRead: 1 });
    // OpenAI's Fast table: 30-minute and 12-hour writes included
    expect(priceForModel("gpt-6-sol-fast")).toEqual({ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, cacheWriteLong: 10 });
    expect(priceForModel("gpt-5.6-luna-fast")).toEqual({ input: 0.4, output: 2.4, cacheRead: 0.04, cacheWrite: 0.5, cacheWriteLong: 1 });
    expect(priceForModel("gpt-5.5-fast")).toEqual({ input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: 12.5, cacheWriteLong: 12.5 });
    expect(priceForModel("gpt-5.4-fast")).toMatchObject({ input: 5, output: 30, cacheRead: 0.5 });
    expect(priceForModel("gpt-5.3-codex-fast")).toMatchObject({ input: 3.5, output: 28, cacheRead: 0.35 });
    expect(priceForModel("gpt-5.4-mini-fast")).toMatchObject({ input: 1.5, output: 9, cacheRead: 0.15 });
    expect(priceForModel("gpt-4o-mini-fast")).toEqual({ input: 0.25, output: 1, cacheRead: 0.125, cacheWrite: 0.25, cacheWriteLong: 0.25 });
    expect(priceForModel("gpt-4.1-fast")).toMatchObject({ input: 3.5, output: 14, cacheRead: 0.875 });
  });

  it("prices OpenAI's Flex and Ultrafast tiers", () => {
    expect(priceForModel("gpt-6-sol-flex")).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWriteLong: 2.5 });
    expect(priceForModel("gpt-5.4-flex")).toEqual({ input: 1.25, output: 7.5, cacheRead: 0.13, cacheWrite: 1.25, cacheWriteLong: 1.25 });
    expect(priceForModel("gpt-5.5-pro-flex")).toMatchObject({ input: 15, output: 90, cacheRead: 15 });
    expect(priceForModel("gpt-5.4-nano-flex")).toMatchObject({ input: 0.1, output: 0.625, cacheRead: 0.01 });
    const ultra = priceForModel("gpt-6.2-sol-ultrafast", TABLE_DATE)!;
    for (const [k, v] of Object.entries({ input: 6, output: 30, cacheRead: 0.3, cacheWrite: 7.5, cacheWriteLong: 15 })) {
      expect(ultra[k as keyof typeof ultra]).toBeCloseTo(v);
    }
    expect(priceForModel("gpt-6-astra-ultrafast")).toMatchObject({ input: 60, output: 300 });
  });

  it("prices usage at the prices in force when it happened", () => {
    // GPT-6.2 Ultrafast: 3x through 2027-02-28 Pacific time, 6x from then on
    expect(priceForModel("gpt-6.2-sol-ultrafast", new Date("2027-03-01T07:59:59Z"))!.input).toBeCloseTo(6);
    expect(priceForModel("gpt-6.2-sol-ultrafast", new Date("2027-03-01T08:00:00Z"))!.input).toBeCloseTo(12);
    expect(priceForModel("us.openai.gpt-6.2-astra-2026-11-01-ultrafast", new Date("2027-04-01T00:00:00Z"))!.input).toBeCloseTo(48);
    const usage = { "gpt-6.2-sol-ultrafast": { inputTokens: 1_000_000 } };
    expect(estimateCost(usage, TABLE_DATE).costUsd).toBeCloseTo(6);
    expect(currentCost({ usage, costUsd: 1, costPricedAs: null, startedAt: new Date("2027-03-02T00:00:00Z") })).toBeCloseTo(12);
    // Each change prices a table entry, in date order
    for (let i = 0; i < PRICE_CHANGES.length; i++) {
      expect(MODEL_PRICES[PRICE_CHANGES[i].id]).toBeDefined();
      if (i > 0) expect(PRICE_CHANGES[i].from.getTime()).toBeGreaterThanOrEqual(PRICE_CHANGES[i - 1].from.getTime());
    }
  });

  it("re-prices stored usage only when its cost was computed with other prices", () => {
    const t = (usage: unknown, costUsd: number | null, costPricedAs: string | null) => ({ usage, costUsd, costPricedAs, startedAt: TABLE_DATE });
    const opus = { "claude-opus-5-5": { inputTokens: 1_000_000 } };
    expect(currentCost(t(opus, 99, null))).toBe(4);
    expect(currentCost(t(opus, 99, "2026-10-06:old"))).toBe(4);
    expect(currentCost(t(opus, 4, PRICING_VERSION))).toBe(4);
    expect(currentCost(t({ "mystery-model": { inputTokens: 1_000_000 } }, 99, null))).toBe(0);
    expect(currentCost(t(null, 45, null))).toBe(45);
    expect(currentCost(t([], 45, null))).toBe(45);
    expect(currentCost(t(null, null, null))).toBeNull();
    expect(PRICING_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}:[0-9a-f]{12}$/);
  });

  it("prices OpenAI cache writes by model generation", () => {
    // GPT-5.6 and GPT-6: a 30-minute cache write is 1.25x input
    // 12-hour writes at 2.5x
    expect(priceForModel("gpt-6.3-astra")).toEqual({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, cacheWriteLong: 20 });
    expect(priceForModel("gpt-5.6-luna")).toMatchObject({ cacheWrite: 0.25, cacheWriteLong: 0.5 });
    // Earlier models charge nothing extra to write the cache
    expect(priceForModel("gpt-5.3-codex")).toEqual({ input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75, cacheWriteLong: 1.75 });
    // No cached-input price: cache reads bill as input
    expect(priceForModel("gpt-5.5-pro")).toEqual({ input: 30, output: 180, cacheRead: 30, cacheWrite: 30, cacheWriteLong: 30 });
  });

  it("keeps every table entry reachable and sane", () => {
    for (const [id, price] of Object.entries(MODEL_PRICES)) {
      expect(priceForModel(id, TABLE_DATE)).toBe(price);
      expect(price.cacheRead).toBeLessThanOrEqual(price.input);
      expect(price.cacheWrite).toBeGreaterThanOrEqual(price.input);
      expect(price.cacheWriteLong).toBeGreaterThanOrEqual(price.cacheWrite);
      expect(price.output).toBeGreaterThan(price.input);
    }
  });

  it("estimates API-equivalent cost and reports unpriced models", () => {
    const r = estimateCost({
      "claude-opus-5-5": { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 10_000_000, cacheWriteTokens: 200_000 },
      "mystery-model": { inputTokens: 5 },
    });
    // 4 + 2 + 2 + 1 = 9
    expect(r.costUsd).toBeCloseTo(9);
    // 1-hour writes at 2x input
    expect(estimateCost({ "claude-opus-5-5": { cacheWriteTokens: 1_000_000, cacheWriteLongTokens: 1_000_000 } }).costUsd).toBeCloseTo(13);
    expect(r.unpricedModels).toEqual(["mystery-model"]);
  });

  it("costs a Codex session's usage", () => {
    const r = estimateCost({
      "gpt-6.1-terra": { inputTokens: 1_000_000, cacheReadTokens: 10_000_000, cacheWriteTokens: 1_000_000, outputTokens: 100_000 },
    });
    // 1 + 0.5 + 1.25 + 0.5
    expect(r.costUsd).toBeCloseTo(3.25);
    expect(r.unpricedModels).toEqual([]);
  });
});
