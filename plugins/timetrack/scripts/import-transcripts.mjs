#!/usr/bin/env node
// Import past Claude Code or Codex sessions into TimeTrack as billable
// agent time.
//
// Reads, locally, Claude Code's $CLAUDE_CONFIG_DIR/projects/**/*.jsonl
// (default ~/.claude) or, with --agent codex, Codex's rollouts in
// $CODEX_HOME/sessions and archived_sessions (default ~/.codex). Sends ONLY,
// per session: its id, working directory, git branch/remote (credentials
// stripped), activity timestamps (compressed into spans) and token counts
// per model. Never sends prompts, messages, tool calls or file contents.
//
//   TIMETRACK_API_URL=https://api.track.alfredo.re TIMETRACK_API_KEY=tt_... \
//     node import-transcripts.mjs [--agent claude_code|codex] [--days 30] [--dry-run] [--include-tracked]
//
// By default it imports only activity after the last AI work already tracked
// in TimeTrack some other way (e.g. an older MCP setup), so that time isn't
// billed twice; --include-tracked imports everything in the window.
//
// Zero dependencies (Node 18+). Safe to re-run: sessions are keyed by id and
// sent whole; earlier imports are replaced only by ones that cover at least
// as much, and sessions tracked live or edited in TimeTrack are left alone.
import { readdirSync, lstatSync, statSync, existsSync, readFileSync, writeFileSync, createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

// No default: a self-hosted user must never send their key and session
// metadata to the hosted service by accident. The plugin's hook sets it.
const API = (process.env.TIMETRACK_API_URL || opt("api-url", "")).replace(/\/$/, "");
const KEY = process.env.TIMETRACK_API_KEY;
const DAYS = Number(opt("days", "30"));
const DRY_RUN = flag("dry-run");
const INCLUDE_TRACKED = flag("include-tracked");
const AGENT = opt("agent", "claude_code");
const AGENT_NAMES = { claude_code: "Claude Code", codex: "Codex" };
if (!Object.prototype.hasOwnProperty.call(AGENT_NAMES, AGENT)) {
  console.error("--agent must be claude_code or codex.");
  process.exit(1);
}
const NAME = AGENT_NAMES[AGENT];
// Claude Code keeps history under $CLAUDE_CONFIG_DIR when it's set (one per
// account); Codex under $CODEX_HOME, in a folder per day, archived
// conversations apart.
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
const ROOTS = opt("dir")
  ? [opt("dir")]
  : AGENT === "codex"
    ? [join(CODEX_HOME, "sessions"), join(CODEX_HOME, "archived_sessions")]
    : [join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects")];
const SPAN_GAP_MS = 60_000; // compress activity closer than this into one span
const MAX_SPAN_MS = 12 * 3600_000; // the server rejects spans over 24 h
const MAX_SPANS = 10_000; // the server's per-session limit
const BATCH = 50;
// Stay under nginx's default 1 MB body limit in front of the API.
const MAX_BODY_BYTES = 800_000;
// Written only after a complete, successful import (the plugin's first-run marker).
const MARK = opt("mark");
// A busy server answers 429 with code import_busy: after holding the
// request in line for up to 20 s when other accounts' imports fill it, or at
// once when another import for this account is running (another machine,
// or /import during the first-run import). Wait and resend the same batch a
// few times before giving up, which would restart the whole import on a
// later session. That's at most about two minutes per batch, so on a busy
// server a long import takes several; /import gives it ten. Other 429s (the
// hourly and daily caps) won't clear soon.
const BUSY_RETRIES = 3;
const BUSY_WAIT_MS = Number(opt("busy-wait-ms", "5000"));

const done = (message) => {
  // Nothing (more) to import is a finished import: don't retry every session.
  console.log(message);
  if (MARK && !DRY_RUN) writeFileSync(MARK, new Date().toISOString() + "\n");
  process.exit(0);
};

if (typeof fetch !== "function") {
  console.error(`The importer needs Node 18 or newer (this is ${process.version}).`);
  process.exit(1);
}
if (!KEY) {
  console.error("Set TIMETRACK_API_KEY (Settings → API keys in TimeTrack).");
  process.exit(1);
}
if (!API) {
  console.error("Set TIMETRACK_API_URL to your TimeTrack API, e.g. https://api.track.alfredo.re");
  process.exit(1);
}
if (!ROOTS.some((root) => existsSync(root))) done(`No ${NAME} sessions found at ${ROOTS.join(" or ")}`);

const since = Date.now() - DAYS * 86400_000;

function* walk(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return; // unreadable directory: skip it, keep the rest
  }
  for (const name of names) {
    const p = join(dir, name);
    let s;
    try {
      s = lstatSync(p);
      // Never follow symlinked directories (loops); a linked file is fine.
      if (s.isSymbolicLink()) {
        s = statSync(p);
        if (s.isDirectory()) continue;
      }
    } catch {
      continue;
    }
    if (s.isDirectory()) yield* walk(p);
    else if (name.endsWith(".jsonl")) yield { path: p, mtimeMs: s.mtimeMs };
  }
}

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

const ACTIVITY_TYPES = new Set(["user", "assistant"]);
const sessions = new Map();
const sessionFor = (id) => {
  let s = sessions.get(id);
  if (!s) {
    s = { times: [], cwd: null, gitBranch: null, gitRemote: null, usage: {}, seen: new Set() };
    sessions.set(id, s);
  }
  return s;
};
// https://user:TOKEN@host/... clones: the credentials never leave the machine.
const stripCredentials = (remote) => remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");

/** Fast mode costs more: TimeTrack prices it as the model id plus "-fast". */
const fastKey = (model, fast) => (fast && !model.endsWith("-fast") ? `${model}-fast` : model);

// The service tiers each model runs with, from Codex's own catalog cache.
// Codex sends a thread's tier only to a model whose catalog entry lists it
// (Flex to any): the entry whose slug is the longest prefix of the model id,
// else of the id without one "provider/" namespace; a model with no entry
// runs at Standard.
let codexCatalog;
const codexTiersOf = (model) => {
  if (codexCatalog === undefined) {
    codexCatalog = null;
    try {
      const cache = JSON.parse(readFileSync(join(CODEX_HOME, "models_cache.json"), "utf8"));
      codexCatalog = new Map();
      for (const m of Array.isArray(cache.models) ? cache.models : []) {
        if (m && typeof m.slug === "string" && m.slug) {
          const tiers = Array.isArray(m.service_tiers) ? m.service_tiers : [];
          codexCatalog.set(m.slug, new Set(tiers.map((t) => t && t.id)));
        }
      }
    } catch {
      // No cache (or one this version can't read): no tier is known to
      // apply, so none but Flex is priced (the cost can come out low, never
      // high).
    }
  }
  if (!codexCatalog) return new Set();
  const byPrefix = (id) => {
    let best = null;
    for (const slug of codexCatalog.keys()) if (id.startsWith(slug) && (!best || slug.length > best.length)) best = slug;
    return best === null ? null : codexCatalog.get(best);
  };
  const slash = model.indexOf("/");
  const suffix = slash > 0 ? model.slice(slash + 1) : "";
  const namespaced = slash > 0 && /^[A-Za-z0-9_-]+$/.test(model.slice(0, slash)) && suffix && !suffix.includes("/");
  return byPrefix(model) ?? (namespaced ? byPrefix(suffix) : null) ?? new Set();
};

/**
 * The usage key for a Codex model on a service tier: the model id plus
 * "-fast" (Codex's "priority"), "-flex", or the tier's own name, priced by
 * TimeTrack (an unknown tier stays unpriced rather than priced as Standard).
 * Only on OpenAI's own API: other providers (Amazon Bedrock, Azure, local
 * ones) have their own tier rules and prices, so their usage is keyed as
 * Standard, a cost that can come out low but never high. Likewise a tier
 * that costs more than Standard is trusted only in sessions whose client
 * can't change one turn's tier (the rollout records only the thread's):
 * Codex's own CLI and exec, and their subagents.
 */
const codexTierKey = (model, tier, provider, fixedTier) => {
  if (provider && provider !== "openai") return model;
  if (typeof tier !== "string" || !tier || tier === "default" || tier === "auto" || tier === "standard") return model;
  const id = tier === "fast" ? "priority" : tier;
  if (id !== "flex" && (!fixedTier || !codexTiersOf(model).has(id))) return model;
  if (id === "priority") return fastKey(model, true);
  return /^[a-z][a-z0-9_]{0,19}$/.test(id) && !model.endsWith(`-${id}`) ? `${model}-${id}` : model;
};

/** Adds a transcript's activity to `sessions` (only for `only`'s ids when given). */
async function readTranscript(file, only) {
  // Streamed: transcripts can be hundreds of MB.
  // Closed on every way out (an early return included): Node 18 leaves the
  // file open otherwise, and an import reads thousands of them.
  let input;
  let lines;
  try {
    input = createReadStream(file, "utf8");
    lines = createInterface({ input, crlfDelay: Infinity });
  } catch {
    input?.destroy();
    return;
  }
  try {
    for await (const line of lines) {
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (!o.sessionId || !o.timestamp || !ACTIVITY_TYPES.has(o.type)) continue;
      if (only && !only.has(o.sessionId)) continue;
      const t = Date.parse(o.timestamp);
      if (!t) continue;
      const s = sessionFor(o.sessionId);
      s.times.push(t);
      // By time, not read order (older files are read last): the session's
      // starting folder and its most recent branch.
      if (o.cwd && t < (s.cwdAt ?? Infinity)) [s.cwd, s.cwdAt] = [o.cwd, t];
      if (o.gitBranch && t >= (s.branchAt ?? -Infinity)) [s.gitBranch, s.branchAt] = [o.gitBranch, t];
      const m = o.message;
      if (o.type === "assistant" && m && m.model && m.usage) {
        // A streamed message is written once per content block; count it once.
        const dedupe = `${m.id || ""}:${o.requestId || ""}`;
        if (s.seen.has(dedupe)) continue;
        s.seen.add(dedupe);
        const model = fastKey(m.model, m.usage.speed === "fast");
        const u = (s.usage[model] ||= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteLongTokens: 0 });
        u.inputTokens += count(m.usage.input_tokens);
        u.outputTokens += count(m.usage.output_tokens);
        u.cacheReadTokens += count(m.usage.cache_read_input_tokens);
        // 1-hour cache writes cost more than 5-minute ones: kept apart.
        const cc = m.usage.cache_creation;
        const long = count(cc && cc.ephemeral_1h_input_tokens);
        u.cacheWriteTokens += Math.max(0, count(m.usage.cache_creation_input_tokens) - long);
        u.cacheWriteLongTokens += long;
      }
    }
  } catch {
    // unreadable file: skip it
  } finally {
    lines.close();
    input.destroy();
  }
}

const CODEX_TOKEN_FIELDS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens"];

/**
 * Adds one Codex usage object to per-model totals. OpenAI counts cache reads
 * and cache writes inside input_tokens, so plain input is what's left.
 */
const addCodexUsage = (usage, model, tokens) => {
  const u = (usage[model.slice(0, 100)] ||= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  u.inputTokens += Math.max(0, tokens.input_tokens - tokens.cached_input_tokens - tokens.cache_write_input_tokens);
  u.cacheReadTokens += tokens.cached_input_tokens;
  u.cacheWriteTokens += tokens.cache_write_input_tokens;
  u.outputTokens += tokens.output_tokens;
};
const codexTokens = (o) => Object.fromEntries(CODEX_TOKEN_FIELDS.map((f) => [f, count(o && o[f])]));

/**
 * Adds a Codex rollout's activity to `sessions` (only for `only`'s ids when
 * given). A rollout is one thread; it starts with a session_meta line whose
 * session_id is the session's (a subagent's thread carries its parent's, as
 * Codex's hooks do), so subagents count toward the session that started
 * them. Every line is written when it happens, so each timestamp is
 * activity.
 *
 * Tokens: each response's usage is a token_usage_record, counted once per
 * response id (a forked or reverted thread starts a new file that doesn't
 * repeat them). Codex versions before those records only wrote token_count
 * totals, which are cumulative per thread and start from the parent's in a
 * fork or the restored value after a revert; there each event adds what
 * grew since the previous one, and the first event of a file (or one whose
 * total went down) adds only its own last response. A session started
 * before a Codex upgrade and resumed after it has both: its totals count
 * until its first record (which comes before its turn's token_count), the
 * records after. Either way the tokens go to the model of the current turn.
 */
async function readCodexRollout(file, only) {
  // Closed on every way out (an early return included): Node 18 leaves the
  // file open otherwise, and an import reads thousands of them.
  let input;
  let lines;
  try {
    input = createReadStream(file, "utf8");
    lines = createInterface({ input, crlfDelay: Infinity });
  } catch {
    input?.destroy();
    return;
  }
  let s = null;
  let model = null;
  // The thread's service tier: "priority" is Codex's Fast tier (the default
  // on some models), "flex" its cheaper one; and its model provider.
  let tier = null;
  let provider = null;
  // Whether the session's client can't override one turn's tier.
  let fixedTier = false;
  let previous = null;
  let recordsStarted = false;
  const fromRecords = {};
  const fromTotals = {};
  try {
    for await (const line of lines) {
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const p = o && typeof o.payload === "object" && o.payload !== null ? o.payload : {};
      if (!s) {
        // Not a rollout this version of Codex writes: skip the file.
        if (o.type !== "session_meta") return;
        const id = typeof p.session_id === "string" && p.session_id ? p.session_id : p.id;
        if (typeof id !== "string" || !id || (only && !only.has(id))) return;
        s = sessionFor(id);
      }
      const t = Date.parse(o.timestamp);
      if (!t) continue;
      s.times.push(t);
      if (o.type === "session_meta") {
        const src = p.source;
        fixedTier = src === "cli" || src === "exec" || (typeof src === "object" && src !== null && "subagent" in src);
        const git = typeof p.git === "object" && p.git !== null ? p.git : {};
        // The folder the session started in; its most recent branch and remote.
        if (typeof p.cwd === "string" && p.cwd && t < (s.cwdAt ?? Infinity)) [s.cwd, s.cwdAt] = [p.cwd, t];
        if (typeof git.branch === "string" && git.branch && t >= (s.branchAt ?? -Infinity)) [s.gitBranch, s.branchAt] = [git.branch, t];
        if (typeof git.repository_url === "string" && git.repository_url && t >= (s.remoteAt ?? -Infinity)) {
          [s.gitRemote, s.remoteAt] = [stripCredentials(git.repository_url), t];
        }
      } else if (o.type === "turn_context" && typeof p.model === "string" && p.model) {
        model = p.model;
      } else if (o.type === "event_msg" && p.type === "thread_settings_applied") {
        const settings = typeof p.thread_settings === "object" && p.thread_settings !== null ? p.thread_settings : {};
        tier = typeof settings.service_tier === "string" ? settings.service_tier : null;
        provider = typeof settings.model_provider_id === "string" ? settings.model_provider_id : null;
      } else if (o.type === "token_usage_record" && typeof p.usage === "object" && p.usage !== null) {
        recordsStarted = true;
        if (typeof p.response_id === "string" && p.response_id) {
          const key = `codex-response:${p.response_id}`;
          if (s.seen.has(key)) continue;
          s.seen.add(key);
        }
        if (model) addCodexUsage(fromRecords, codexTierKey(model, tier, provider, fixedTier), codexTokens(p.usage));
      } else if (o.type === "event_msg" && p.type === "token_count") {
        const info = typeof p.info === "object" && p.info !== null ? p.info : {};
        if (typeof info.total_token_usage !== "object" || info.total_token_usage === null) continue;
        const total = codexTokens(info.total_token_usage);
        const last = typeof info.last_token_usage === "object" && info.last_token_usage !== null ? codexTokens(info.last_token_usage) : null;
        const grewSince = previous && CODEX_TOKEN_FIELDS.every((f) => total[f] >= previous[f]);
        const added = grewSince
          ? Object.fromEntries(CODEX_TOKEN_FIELDS.map((f) => [f, total[f] - previous[f]]))
          : (last ?? total);
        previous = total;
        if (model && !recordsStarted) addCodexUsage(fromTotals, codexTierKey(model, tier, provider, fixedTier), added);
      }
    }
  } catch {
    // unreadable file: skip it
  } finally {
    lines.close();
    input.destroy();
  }
  if (!s) return;
  for (const part of [fromTotals, fromRecords]) {
    for (const [m, u] of Object.entries(part)) {
      const total = (s.usage[m] ||= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
      for (const k of Object.keys(total)) total[k] += u[k];
    }
  }
}

const read = AGENT === "codex" ? readCodexRollout : readTranscript;

// The window picks sessions, never files: a session is selected when it has
// activity in the window, and is then sent with ALL of its activity —
// including older files that belong to it, such as subagent transcripts in
// <project>/<sessionId>/subagents/ (Claude Code) or subagent threads
// (Codex). A re-import with a shorter window must never send less of a
// session than an earlier import stored.
const files = ROOTS.flatMap((root) => [...walk(root)]);
for (const f of files) if (f.mtimeMs >= since) await read(f.path);
const selected = new Set([...sessions].filter(([, s]) => s.times.some((t) => t >= since)).map(([id]) => id));
for (const f of files) {
  if (f.mtimeMs >= since) continue;
  if (AGENT === "codex") {
    // Its first line says which session it belongs to.
    if (selected.size > 0) await readCodexRollout(f.path, selected);
    continue;
  }
  const parts = f.path.split(/[\\/]/).map((part) => part.replace(/\.jsonl$/, ""));
  if (parts.some((part) => selected.has(part))) await readTranscript(f.path, selected);
}

const remotes = new Map();
const remoteFor = (cwd) => {
  if (!cwd) return null;
  if (remotes.has(cwd)) return remotes.get(cwd);
  let r = null;
  try {
    if (existsSync(cwd)) {
      r = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim() || null;
    }
  } catch {
    r = null;
  }
  if (r) r = stripCredentials(r);
  if (r && r.length > 500) r = null;
  remotes.set(cwd, r);
  return r;
};

const toSpans = (times) => {
  const sorted = [...times].sort((a, b) => a - b);
  const spans = [];
  for (const t of sorted) {
    const last = spans[spans.length - 1];
    // Close a span at 12 h even during constant activity: the server
    // rejects single spans over a day.
    if (last && t - last[1] <= SPAN_GAP_MS && t - last[0] < MAX_SPAN_MS) last[1] = t;
    else spans.push([t, t]);
  }
  return spans;
};

/**
 * Spans for one session, within the server's limit. Merging over a wider
 * gap would bill idle time, so a session with more spans than the server
 * takes keeps its most recent ones, and says so.
 */
const fitSpans = (times) => {
  let spans = toSpans(times);
  if (spans.length > MAX_SPANS) {
    console.error(`  note: one very long session was trimmed to its last ${MAX_SPANS} stretches of activity`);
    spans = spans.slice(-MAX_SPANS);
  }
  return spans.map(([a, b]) => [new Date(a).toISOString(), new Date(b).toISOString()]);
};

const payload = [];
for (const [sessionKey, s] of sessions) {
  if (s.times.length < 2) continue;
  // The window selects sessions active in it; each is sent whole.
  if (!s.times.some((t) => t >= since)) continue;
  payload.push({
    sessionKey,
    agent: AGENT,
    // Clamped to what the server accepts, so one odd session can't fail a batch.
    cwd: s.cwd ? s.cwd.slice(0, 1000) : null,
    gitBranch: s.gitBranch ? s.gitBranch.slice(0, 255) : null,
    // Codex recorded the session's remote; Claude Code's is looked up now.
    gitRemote: s.gitRemote && s.gitRemote.length <= 500 ? s.gitRemote : remoteFor(s.cwd),
    spans: fitSpans(s.times),
    usage: Object.keys(s.usage).length ? s.usage : undefined,
  });
}

if (payload.length === 0) done(`No ${NAME} sessions in the last ${DAYS} days.`);

// A server before usage format 2 would drop Claude's 1-hour cache writes
// (cacheWriteLongTokens): send them as cache writes instead, so they're
// priced at the 5-minute rate rather than lost.
const serverUsageVersion = await fetch(`${API}/agent-sessions/import`, {
  headers: { Authorization: `Bearer ${KEY}`, "X-Client": "import" },
  signal: AbortSignal.timeout(30_000),
})
  .then((r) => (r.ok ? r.json() : {}))
  .then((j) => (Number.isInteger(j && j.usageVersion) ? j.usageVersion : 1))
  .catch(() => 1);
if (serverUsageVersion < 2) {
  for (const p of payload) {
    for (const u of Object.values(p.usage ?? {})) {
      if (u.cacheWriteLongTokens) u.cacheWriteTokens += u.cacheWriteLongTokens;
      delete u.cacheWriteLongTokens;
    }
  }
}

const hm = (sec) => {
  const minutes = Math.round(sec / 60);
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
};
let tracked = 0;
let imported = 0;
let skipped = 0;
let updated = 0;
const byProject = new Map();
let limited = null;
let trackedUntil = null;

// Batches of at most BATCH sessions and MAX_BODY_BYTES of JSON.
const batches = [];
let current = [];
let size = 0;
for (const session of payload) {
  const bytes = Buffer.byteLength(JSON.stringify(session)) + 1;
  if (current.length > 0 && (current.length >= BATCH || size + bytes > MAX_BODY_BYTES)) {
    batches.push(current);
    current = [];
    size = 0;
  }
  current.push(session);
  size += bytes;
}
if (current.length > 0) batches.push(current);

const skippedBy = new Map();
const sendBatch = async (batch) => {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(`${API}/agent-sessions/import`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", "X-Client": "import" },
        // usageVersion 2: inputTokens excludes cache reads and writes.
        body: JSON.stringify({ dryRun: DRY_RUN, afterTrackedWork: !INCLUDE_TRACKED, usageVersion: 2, sessions: batch }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      console.error(`Couldn't reach TimeTrack at ${API}: ${e?.cause?.code || e?.message || e}`);
      process.exit(1);
    }
    if (res.status !== 429 || attempt >= BUSY_RETRIES) return res;
    const body = await res.clone().json().catch(() => ({}));
    if (body.code !== "import_busy") return res;
    await res.body?.cancel().catch(() => {});
    const wait = BUSY_WAIT_MS * (attempt + 1);
    console.error(`TimeTrack is busy with other imports; retrying in ${Math.round(wait / 1000)} s...`);
    await new Promise((r) => setTimeout(r, wait));
  }
};

for (const batch of batches) {
  const res = await sendBatch(batch);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`TimeTrack refused the import (${res.status}): ${body.error || "unknown error"}`);
    // No marker: the plugin retries on a later session start.
    process.exit(1);
  }
  tracked += body.totals.trackedSeconds;
  imported += body.totals.sessions;
  skipped += body.totals.skipped;
  for (const r of body.sessions ?? []) {
    if (r.status === "replaced") updated += 1;
    else if (r.status !== "imported") skippedBy.set(r.status, (skippedBy.get(r.status) || 0) + 1);
  }
  limited ||= body.limitedByPlan;
  trackedUntil ||= body.trackedUntil;
  for (const row of body.totals.byProject) {
    const name = row.project?.name ?? "No project yet";
    byProject.set(name, (byProject.get(name) || 0) + row.seconds);
  }
}

const fresh = imported - updated;
const counts = updated ? `${fresh} new and ${updated} earlier-imported` : `${imported}`;
console.log(`${DRY_RUN ? "Would import" : "Imported"} ${counts} ${NAME} sessions — ${hm(tracked)} of agent time (last ${DAYS} days)`);
for (const [name, sec] of [...byProject].sort((a, b) => b[1] - a[1])) console.log(`  ${hm(sec).padStart(8)}  ${name}`);
const SKIP_LABELS = {
  skipped_live: "tracked live",
  skipped_edited: "edited in TimeTrack since the last import",
  skipped_plan: "older than your plan's history window",
  skipped_partial: "already imported with more history than these transcripts have",
  skipped_tracked: "already tracked in TimeTrack another way",
  empty: "too short to bill",
  invalid: "unreadable",
};
if (skipped) {
  const parts = [...skippedBy].map(([status, n]) => `${n} ${SKIP_LABELS[status] ?? status}`);
  console.log(`  (${skipped} skipped: ${parts.join(", ")})`);
}
if (limited) console.log(`  Free plan: only the last ${limited.historyDays} days were included.`);
if (trackedUntil) {
  console.log(
    `  Started after ${new Date(trackedUntil).toLocaleString()}, when AI work tracked in TimeTrack another way (through MCP or the API, by any agent) last ended, so no time is billed twice. --include-tracked imports the earlier sessions anyway.`
  );
}
if (byProject.has("No project yet")) {
  console.log("  Tip: link a repo to a project in TimeTrack and re-run to assign those sessions.");
}
if (DRY_RUN) console.log("Nothing was written. Run again without --dry-run to import.");
else if (MARK) writeFileSync(MARK, new Date().toISOString() + "\n");
