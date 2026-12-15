/**
 * API list prices (USD per million tokens) for the models coding agents run
 * on, Claude (Claude Code) and OpenAI (Codex), used to turn agent token usage
 * into a cost line. These are API-equivalent costs: developers on a flat
 * subscription don't pay per token, so timesheets label the figure
 * "API-equivalent" and cost pass-through is opt-in per project.
 *
 * Sources, as of PRICING_AS_OF (update when prices change):
 * - https://platform.claude.com/docs/en/about-claude/pricing — cache writes
 *   at the 5-minute rate (1.25x input).
 * - https://developers.openai.com/api/docs/pricing, Standard tier — cache
 *   writes at the default 30-minute rate (1.25x input) on GPT-5.6 and the
 *   GPT-6 family; earlier models charge nothing extra to write the cache.
 *
 * Usage arrives as totals per session, so prices that depend on a request's
 * prompt length (Claude Haiku 5.5 above 100K tokens, OpenAI's long context
 * above 272K) can't be applied: the base rate is used. Claude's fast mode is
 * priced under the model id plus "-fast" (the importer keys fast-mode usage
 * that way; Microsoft Foundry's fast deployments are named so).
 */
export const PRICING_AS_OF = "2026-12-15";

export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** Cache writes at 1.25x input. */
const p = (input: number, output: number, cacheRead: number): ModelPrice => ({
  input,
  output,
  cacheWrite: input * 1.25,
  cacheRead,
});

/**
 * OpenAI models before GPT-5.6: a cache write costs plain input. Models with
 * no cached-input price bill cache reads as plain input too.
 */
const flatWrite = (input: number, output: number, cacheRead = input): ModelPrice => ({
  input,
  output,
  cacheWrite: input,
  cacheRead,
});

/** Keyed by model id; see priceForModel for the ids each key covers. */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-fable-5-2": p(8, 40, 0.2),
  "claude-mythos-5-2": p(8, 40, 0.2),
  "claude-fable-5-1": p(10, 50, 0.25),
  "claude-mythos-5-1": p(10, 50, 0.25),
  "claude-fable-5": p(10, 50, 1.0),
  "claude-mythos-5": p(10, 50, 1.0),
  "claude-opus-5-5": p(4, 20, 0.2),
  "claude-opus-5": p(5, 25, 0.5),
  "claude-opus-4-8": p(5, 25, 0.5),
  "claude-opus-4-7": p(5, 25, 0.5),
  "claude-opus-4-6": p(5, 25, 0.5),
  "claude-opus-4-5": p(5, 25, 0.5),
  "claude-opus-4-1": p(15, 75, 1.5),
  "claude-opus-4": p(15, 75, 1.5),
  "claude-sonnet-5-5": p(2, 10, 0.1),
  "claude-sonnet-5": p(2, 10, 0.2),
  "claude-sonnet-4-6": p(3, 15, 0.3),
  "claude-sonnet-4-5": p(3, 15, 0.3),
  "claude-sonnet-4": p(3, 15, 0.3),
  "claude-haiku-5-5": p(0.1, 0.5, 0.01),
  "claude-haiku-4-5": p(1, 5, 0.1),
  // Fast mode: premium input/output; the model's cache multipliers apply on top.
  "claude-fable-5-2-fast": p(16, 80, 0.4),
  "claude-mythos-5-2-fast": p(16, 80, 0.4),
  "claude-opus-5-5-fast": p(8, 40, 0.4),
  "claude-opus-5-fast": p(10, 50, 1.0),
  // Its last price: fast mode on Opus 4.8 ended 2026-11-30.
  "claude-opus-4-8-fast": p(10, 50, 1.0),

  "gpt-6.3-astra": p(8, 40, 0.4),
  "gpt-6.2-astra": p(8, 40, 0.4),
  "gpt-6-astra": p(10, 50, 1.0),
  "gpt-6.2-sol": p(2, 10, 0.1),
  "gpt-6.1-sol": p(2, 10, 0.1),
  "gpt-6-sol": p(2, 10, 0.2),
  "gpt-6.1-terra": p(1, 5, 0.05),
  "gpt-6-luna": p(0.1, 0.5, 0.01),
  "gpt-6-cyber": p(20, 100, 2.0),
  "gpt-5.6-sol": p(5, 30, 0.5),
  "gpt-5.6-terra": p(2, 12, 0.2),
  "gpt-5.6-luna": p(0.2, 1.2, 0.02),
  "gpt-5.5": flatWrite(5, 30, 0.5),
  "gpt-5.5-pro": flatWrite(30, 180),
  "gpt-5.4": flatWrite(2.5, 15, 0.25),
  "gpt-5.4-pro": flatWrite(30, 180),
  "gpt-5.4-mini": flatWrite(0.75, 4.5, 0.075),
  "gpt-5.4-nano": flatWrite(0.2, 1.25, 0.02),
  "gpt-5.3-codex": flatWrite(1.75, 14, 0.175),
  "gpt-5.2": flatWrite(1.75, 14, 0.175),
  "gpt-5.2-pro": flatWrite(21, 168),
  "gpt-5.1": flatWrite(1.25, 10, 0.125),
  "gpt-4.1": flatWrite(2, 8, 0.5),
  "gpt-4.1-mini": flatWrite(0.4, 1.6, 0.1),
  "gpt-4o": flatWrite(2.5, 10, 1.25),
  "gpt-4o-mini": flatWrite(0.15, 0.6, 0.075),
};

// What may follow a priced id and still name the same model at the same
// price: an Anthropic or Vertex snapshot date (-20250929, @20250929), a
// Bedrock version (-v1:0) or an OpenAI snapshot date (-2026-03-05). Anything
// else is another model (claude-fable-5-2 isn't claude-fable-5, gpt-5.4-mini
// isn't gpt-5.4): priced by its own entry, or not at all.
const SNAPSHOT = /^(?:(?:[-@]\d{8})?(?:-v\d+(?::\d+)?)?|-\d{4}-\d{2}-\d{2})$/;

const KEYS = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length);

export function priceForModel(model: string): ModelPrice | null {
  const id = model
    .trim()
    .toLowerCase()
    // Claude Code's context-window tag: claude-opus-4-6[1m]
    .replace(/\[.*\]$/, "")
    // Gateway prefixes (openai/gpt-5.4) and Bedrock's provider prefixes,
    // routed or not (anthropic.…, us.anthropic.…, us-gov.anthropic.…, openai.…)
    .replace(/^(?:openai|anthropic)\//, "")
    .replace(/^(?:[a-z]+(?:-[a-z]+)?\.)?(?:anthropic|openai)\./, "");
  const key = KEYS.find((k) => id.startsWith(k) && SNAPSHOT.test(id.slice(k.length)));
  return key ? MODEL_PRICES[key] : null;
}

export interface TokenCounts {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CostEstimate {
  costUsd: number;
  /** Models we have no price for (their tokens are not counted). */
  unpricedModels: string[];
}

/** Sums the API-equivalent cost of per-model token usage. */
export function estimateCost(usage: Record<string, TokenCounts> | null | undefined): CostEstimate {
  let costUsd = 0;
  const unpricedModels: string[] = [];
  for (const [model, u] of Object.entries(usage ?? {})) {
    const price = priceForModel(model);
    if (!price) {
      unpricedModels.push(model);
      continue;
    }
    costUsd +=
      ((u.inputTokens ?? 0) * price.input +
        (u.outputTokens ?? 0) * price.output +
        (u.cacheWriteTokens ?? 0) * price.cacheWrite +
        (u.cacheReadTokens ?? 0) * price.cacheRead) /
      1_000_000;
  }
  return { costUsd: Math.round(costUsd * 10_000) / 10_000, unpricedModels };
}

/**
 * A timer's cost at today's prices: from its stored usage when it has any
 * (so a sheet labeled PRICING_AS_OF shows exactly those prices), else the
 * cost stored with it.
 */
export function currentCost(usage: unknown, storedCostUsd: number | null): number | null {
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return storedCostUsd;
  return estimateCost(usage as Record<string, TokenCounts>).costUsd;
}
