import { createHash } from "node:crypto";

/**
 * API list prices (USD per million tokens) for the models coding agents run
 * on, Claude (Claude Code) and OpenAI (Codex), used to turn agent token usage
 * into a cost line. These are API-equivalent costs: developers on a flat
 * subscription don't pay per token, so timesheets label the figure
 * "API-equivalent" and cost pass-through is opt-in per project.
 *
 * Sources, as of PRICING_AS_OF (update when prices change):
 * - https://platform.claude.com/docs/en/about-claude/pricing — cache writes
 *   at the 5-minute rate (1.25x input), 1-hour writes at 2x.
 * - https://developers.openai.com/api/docs/pricing, Standard, Fast, Flex and
 *   Ultrafast tiers — on GPT-5.6 and the GPT-6 family, cache writes at the
 *   default 30-minute rate (1.25x input) and 12-hour writes at 2.5x; earlier
 *   models charge nothing extra to write the cache.
 *
 * Usage is priced when it's shown (see currentCost), at the prices in force
 * when its session started: a correction of a wrong price edits the table
 * (and so applies to all usage), a price change goes in PRICE_CHANGES with
 * the date it takes effect (and so applies to usage from then on).
 *
 * Usage arrives as totals per session, so prices that depend on a request's
 * prompt length (Claude Haiku 5.5 above 100K tokens, OpenAI's long context
 * above 272K) can't be applied: the base rate is used. Claude's fast mode
 * and OpenAI's Fast tier are priced under the model id plus "-fast",
 * OpenAI's Flex and Ultrafast tiers under "-flex" and "-ultrafast" (the
 * importer keys usage so; Microsoft Foundry's fast deployments are named so).
 */
export const PRICING_AS_OF = "2026-12-15";

export interface ModelPrice {
  input: number;
  output: number;
  /** Cache writes with the default lifetime: Claude's 5 minutes, OpenAI's 30. */
  cacheWrite: number;
  /** Cache writes with the longer lifetime: Claude's 1 hour, OpenAI's 12. */
  cacheWriteLong: number;
  cacheRead: number;
}

const claude = (input: number, output: number, cacheRead: number): ModelPrice => ({
  input,
  output,
  cacheWrite: input * 1.25,
  cacheWriteLong: input * 2,
  cacheRead,
});

/** OpenAI GPT-5.6 and the GPT-6 family. */
const gpt = (input: number, output: number, cacheRead: number): ModelPrice => ({
  input,
  output,
  cacheWrite: input * 1.25,
  cacheWriteLong: input * 2.5,
  cacheRead,
});

/**
 * OpenAI models before GPT-5.6: a cache write costs plain input. Models with
 * no cached-input price bill cache reads as plain input too.
 */
const gptFlat = (input: number, output: number, cacheRead = input): ModelPrice => ({
  input,
  output,
  cacheWrite: input,
  cacheWriteLong: input,
  cacheRead,
});

const BASE_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": claude(8, 40, 0.2),
  "claude-mythos-5-2": claude(8, 40, 0.2),
  "claude-fable-5-1": claude(10, 50, 0.25),
  "claude-mythos-5-1": claude(10, 50, 0.25),
  "claude-fable-5": claude(10, 50, 1.0),
  "claude-mythos-5": claude(10, 50, 1.0),
  "claude-opus-5-5": claude(4, 20, 0.2),
  "claude-opus-5": claude(5, 25, 0.5),
  "claude-opus-4-8": claude(5, 25, 0.5),
  "claude-opus-4-7": claude(5, 25, 0.5),
  "claude-opus-4-6": claude(5, 25, 0.5),
  "claude-opus-4-5": claude(5, 25, 0.5),
  "claude-opus-4-1": claude(15, 75, 1.5),
  "claude-opus-4": claude(15, 75, 1.5),
  "claude-sonnet-5-5": claude(2, 10, 0.1),
  "claude-sonnet-5": claude(2, 10, 0.2),
  "claude-sonnet-4-6": claude(3, 15, 0.3),
  "claude-sonnet-4-5": claude(3, 15, 0.3),
  "claude-sonnet-4": claude(3, 15, 0.3),
  "claude-haiku-5-5": claude(0.1, 0.5, 0.01),
  "claude-haiku-4-5": claude(1, 5, 0.1),

  "gpt-6.3-astra": gpt(8, 40, 0.4),
  "gpt-6.2-astra": gpt(8, 40, 0.4),
  "gpt-6-astra": gpt(10, 50, 1.0),
  "gpt-6.2-sol": gpt(2, 10, 0.1),
  "gpt-6.1-sol": gpt(2, 10, 0.1),
  "gpt-6-sol": gpt(2, 10, 0.2),
  "gpt-6.1-terra": gpt(1, 5, 0.05),
  "gpt-6-luna": gpt(0.1, 0.5, 0.01),
  "gpt-6-cyber": gpt(20, 100, 2.0),
  "gpt-5.6-sol": gpt(5, 30, 0.5),
  "gpt-5.6-terra": gpt(2, 12, 0.2),
  "gpt-5.6-luna": gpt(0.2, 1.2, 0.02),
  "gpt-5.5": gptFlat(5, 30, 0.5),
  "gpt-5.5-pro": gptFlat(30, 180),
  "gpt-5.4": gptFlat(2.5, 15, 0.25),
  "gpt-5.4-pro": gptFlat(30, 180),
  "gpt-5.4-mini": gptFlat(0.75, 4.5, 0.075),
  "gpt-5.4-nano": gptFlat(0.2, 1.25, 0.02),
  "gpt-5.3-codex": gptFlat(1.75, 14, 0.175),
  "gpt-5.2": gptFlat(1.75, 14, 0.175),
  "gpt-5.2-pro": gptFlat(21, 168),
  "gpt-5.1": gptFlat(1.25, 10, 0.125),
  "gpt-4.1": gptFlat(2, 8, 0.5),
  "gpt-4.1-mini": gptFlat(0.4, 1.6, 0.1),
  "gpt-4o": gptFlat(2.5, 10, 1.25),
  "gpt-4o-mini": gptFlat(0.15, 0.6, 0.075),
};

// Other speed tiers, where the published prices are exact multiples of the
// model's (cache rates included): every rate times the factor.
const TIER_FACTORS: Record<"-fast" | "-flex" | "-ultrafast", Record<string, number>> = {
  // Claude fast mode; OpenAI's Fast tier (Codex's "priority"). claude-opus-4-8
  // keeps its last price: its fast mode ended 2026-11-30.
  "-fast": {
    "claude-fable-5-2": 2,
    "claude-mythos-5-2": 2,
    "claude-opus-5-5": 2,
    "claude-opus-5": 2,
    "claude-opus-4-8": 2,
    "gpt-6.3-astra": 2,
    "gpt-6.2-astra": 2,
    "gpt-6-astra": 2,
    "gpt-6.2-sol": 2,
    "gpt-6.1-sol": 2,
    "gpt-6-sol": 2,
    "gpt-6.1-terra": 2,
    "gpt-6-luna": 2,
    "gpt-5.6-sol": 2,
    "gpt-5.6-terra": 2,
    "gpt-5.6-luna": 2,
    "gpt-5.5": 2.5,
    "gpt-5.4": 2,
    "gpt-5.4-mini": 2,
    "gpt-5.3-codex": 2,
    "gpt-5.2": 2,
    "gpt-5.1": 2,
  },
  "-flex": {
    "gpt-6-astra": 0.5,
    "gpt-6.1-sol": 0.5,
    "gpt-6-sol": 0.5,
    "gpt-6.1-terra": 0.5,
    "gpt-6-luna": 0.5,
    "gpt-5.6-sol": 0.5,
    "gpt-5.6-terra": 0.5,
    "gpt-5.6-luna": 0.5,
    "gpt-5.5": 0.5,
    "gpt-5.5-pro": 0.5,
    "gpt-5.4-pro": 0.5,
    "gpt-5.4-mini": 0.5,
    "gpt-5.4-nano": 0.5,
    "gpt-5.2": 0.5,
    "gpt-5.1": 0.5,
  },
  // GPT-6.2's are promotional until 2027-02-28: see PRICE_CHANGES.
  "-ultrafast": {
    "gpt-6.2-astra": 3,
    "gpt-6.2-sol": 3,
    "gpt-6-astra": 6,
    "gpt-6.1-sol": 6,
  },
};

// Published tier prices that aren't a clean multiple.
const TIER_PRICES: Record<string, ModelPrice> = {
  "gpt-4.1-fast": gptFlat(3.5, 14, 0.875),
  "gpt-4.1-mini-fast": gptFlat(0.7, 2.8, 0.175),
  "gpt-4o-fast": gptFlat(4.25, 17, 2.125),
  "gpt-4o-mini-fast": gptFlat(0.25, 1, 0.125),
  "gpt-5.4-flex": gptFlat(1.25, 7.5, 0.13),
};

const times = (price: ModelPrice, k: number): ModelPrice => ({
  input: price.input * k,
  output: price.output * k,
  cacheWrite: price.cacheWrite * k,
  cacheWriteLong: price.cacheWriteLong * k,
  cacheRead: price.cacheRead * k,
});

/** Keyed by model id; see priceForModel for the ids each key covers. */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  ...BASE_PRICES,
  ...Object.fromEntries(
    Object.entries(TIER_FACTORS).flatMap(([tier, factors]) =>
      Object.entries(factors).map(([id, k]) => [`${id}${tier}`, times(BASE_PRICES[id], k)])
    )
  ),
  ...TIER_PRICES,
};

const TIERS = Object.keys(TIER_FACTORS);

/** Price changes with the moment they take effect, oldest first. */
export const PRICE_CHANGES: ReadonlyArray<{ id: string; from: Date; price: ModelPrice }> = [
  // OpenAI's GPT-6.2 Ultrafast promotion (3x) ends 2027-02-28, Pacific time.
  { id: "gpt-6.2-astra-ultrafast", from: new Date("2027-03-01T08:00:00Z"), price: times(BASE_PRICES["gpt-6.2-astra"], 6) },
  { id: "gpt-6.2-sol-ultrafast", from: new Date("2027-03-01T08:00:00Z"), price: times(BASE_PRICES["gpt-6.2-sol"], 6) },
];

/**
 * Identifies the prices costs are computed with: stored costs from another
 * version are re-priced (on read, and by jobs/repriceCosts). Changes with the
 * table, PRICE_CHANGES or PRICING_AS_OF (bump it when how ids match changes).
 */
export const PRICING_VERSION = `${PRICING_AS_OF}:${createHash("sha256")
  .update(JSON.stringify({ prices: MODEL_PRICES, changes: PRICE_CHANGES }))
  .digest("hex")
  .slice(0, 12)}`;

/** The table's price for `key`, or the latest change of it in force at `at`. */
const priceAt = (key: string, at: Date): ModelPrice => {
  let price = MODEL_PRICES[key];
  for (const c of PRICE_CHANGES) if (c.id === key && at.getTime() >= c.from.getTime()) price = c.price;
  return price;
};

// What may follow a priced id and still name the same model at the same
// price: an Anthropic or Vertex snapshot date (-20250929, @20250929), a
// Bedrock version (-v1:0) or an OpenAI snapshot date (-2026-03-05). Anything
// else is another model (claude-fable-5-2 isn't claude-fable-5, gpt-5.4-mini
// isn't gpt-5.4): priced by its own entry, or not at all.
const SNAPSHOT = /^(?:(?:[-@]\d{8})?(?:-v\d+(?::\d+)?)?|-\d{4}-\d{2}-\d{2})$/;

const KEYS = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length);

const keyFor = (id: string) => KEYS.find((k) => id.startsWith(k) && SNAPSHOT.test(id.slice(k.length)));

/** The price of `model` for usage at `at` (default: now). */
export function priceForModel(model: string, at: Date = new Date()): ModelPrice | null {
  const id = model
    .trim()
    .toLowerCase()
    // Claude Code's context-window tag, wherever it is: claude-opus-4-6[1m],
    // claude-opus-5-5[1m]-fast
    .replace(/\[[^\]]*\]/g, "")
    // Gateway prefixes (openai/gpt-5.4) and Bedrock's provider prefixes,
    // routed or not (anthropic.…, us.anthropic.…, us-gov.anthropic.…, openai.…)
    .replace(/^(?:openai|anthropic)\//, "")
    .replace(/^(?:[a-z]+(?:-[a-z]+)?\.)?(?:anthropic|openai)\./, "");
  const key = keyFor(id);
  if (key) return priceAt(key, at);
  // A tier after a snapshot id (gpt-5.4-2026-03-05-fast): the tier's price
  // for the model it's a snapshot of.
  const tier = TIERS.find((t) => id.endsWith(t));
  const base = tier ? keyFor(id.slice(0, -tier.length)) : undefined;
  if (!tier || !base) return null;
  // Fast usage of a model with no published fast price: its standard
  // price, understated rather than dropped. Other tiers can cost less than
  // standard, so they stay unpriced.
  if (MODEL_PRICES[`${base}${tier}`]) return priceAt(`${base}${tier}`, at);
  return tier === "-fast" ? priceAt(base, at) : null;
}

export interface TokenCounts {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWriteLongTokens?: number;
}

export interface CostEstimate {
  costUsd: number;
  /** Models we have no price for (their tokens are not counted). */
  unpricedModels: string[];
}

/** Sums the API-equivalent cost of per-model token usage at `at` (default: now). */
export function estimateCost(usage: Record<string, TokenCounts> | null | undefined, at: Date = new Date()): CostEstimate {
  let costUsd = 0;
  const unpricedModels: string[] = [];
  for (const [model, u] of Object.entries(usage ?? {})) {
    const price = priceForModel(model, at);
    if (!price) {
      unpricedModels.push(model);
      continue;
    }
    costUsd +=
      ((u.inputTokens ?? 0) * price.input +
        (u.outputTokens ?? 0) * price.output +
        (u.cacheWriteTokens ?? 0) * price.cacheWrite +
        (u.cacheWriteLongTokens ?? 0) * price.cacheWriteLong +
        (u.cacheReadTokens ?? 0) * price.cacheRead) /
      1_000_000;
  }
  return { costUsd: Math.round(costUsd * 10_000) / 10_000, unpricedModels };
}

/**
 * A timer's cost by the current prices (PRICING_VERSION), at the prices in
 * force when it started: its stored cost when that was computed with them
 * (or there's no usage to price), else priced from its usage.
 */
export function currentCost(t: {
  usage: unknown;
  costUsd: number | null;
  costPricedAs: string | null;
  startedAt: Date;
}): number | null {
  const { usage } = t;
  if (t.costPricedAs === PRICING_VERSION || typeof usage !== "object" || usage === null || Array.isArray(usage)) {
    return t.costUsd;
  }
  return estimateCost(usage as Record<string, TokenCounts>, t.startedAt).costUsd;
}
