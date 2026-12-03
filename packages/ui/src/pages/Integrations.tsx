import React, { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CheckCircleIcon } from "@heroicons/react/24/solid";
import api from "../services/api";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import type { Timer } from "../types/agent";

const apiBase = () => {
  const configured = (import.meta as { env?: Record<string, string> }).env?.VITE_API_URL;
  if (configured && /^https?:\/\//.test(configured)) return configured.replace(/\/$/, "");
  return `${window.location.origin}/api`;
};

/** What the plugin and the Codex hook use when TIMETRACK_API_URL isn't set. */
const DEFAULT_API = "https://api.track.alfredo.re";
const CODEX_INSTALL_URL =
  "https://raw.githubusercontent.com/alfredoreduarte/timetrack/main/plugins/timetrack/codex/install.sh";

type Agent = "claude_code" | "codex";
const AGENT_NAMES: Record<Agent, string> = { claude_code: "Claude Code", codex: "Codex" };

const Snippet: React.FC<{ code: string; label: string }> = ({ code, label }) => {
  const { copied, copyToClipboard } = useCopyToClipboard();
  return (
    <div className="relative">
      <pre className="bg-gray-900 text-gray-100 text-xs rounded-lg p-3 pr-20 overflow-x-auto" aria-label={label}>
        <code>{code}</code>
      </pre>
      <button
        className="absolute top-2 right-2 text-xs bg-white/10 hover:bg-white/20 text-white rounded px-2 py-1"
        onClick={() => copyToClipboard(code)}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
};

/**
 * Onboarding for AI agents: create a key, install the Claude Code plugin or
 * the Codex hooks, and watch for the first tracked session.
 * `?agent=codex` opens the Codex steps.
 */
const Integrations: React.FC = () => {
  const [params, setParams] = useSearchParams();
  const agent: Agent = params.get("agent") === "codex" ? "codex" : "claude_code";
  const name = AGENT_NAMES[agent];
  const [token, setToken] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [agentTimers, setAgentTimers] = useState<Timer[] | null>(null);

  useEffect(() => {
    let alive = true;
    const check = () =>
      // As many as the API gives: imported past sessions end long ago, and a
      // busy account's other agents fill the most recent ones.
      api.timers.list("all", 200).then(
        (ts) => alive && setAgentTimers(ts.filter((t) => t.isAiGenerated)),
        () => alive && setAgentTimers([])
      );
    check();
    const id = setInterval(check, 5000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const createKey = async () => {
    setKeyError(null);
    try {
      const r = await api.apiKeys.create({ name, aiByDefault: true });
      setToken(r.token);
    } catch (e) {
      setKeyError((e as { response?: { data?: { error?: string } } })?.response?.data?.error || "Couldn't create a key");
    }
  };

  const choose = (next: Agent) => {
    const nextParams = new URLSearchParams(params);
    if (next === "codex") nextParams.set("agent", "codex");
    else nextParams.delete("agent");
    setParams(nextParams, { replace: true });
  };

  const base = apiBase();
  const customApi = base !== DEFAULT_API;
  // Codex sessions on the Codex steps; on Claude Code's, any agent session
  // but Codex's (MCP clients included, as before). Only sessions tracked
  // live say the hooks work: imported past ones (the Codex installer imports
  // before the hooks are trusted) are counted apart, and for Codex only the
  // hooks' own timers count (a timer the agent starts over MCP doesn't show
  // the hooks are trusted).
  const mine = (agentTimers ?? []).filter((t) => (agent === "codex" ? t.agent === "codex" : t.agent !== "codex"));
  const sessions = mine.filter((t) => (agent === "codex" ? t.createdVia === "codex" : t.createdVia !== "import"));
  const imported = mine.filter((t) => t.createdVia === "import").length;
  const connected = sessions.length > 0;
  const keyText = token ?? "tt_your_key";
  // Only in shells you type in: Codex runs commands in login shells, which
  // read ~/.zshenv and (for bash) often ~/.bashrc.
  const codexEnv = `case $- in *i*) export TIMETRACK_API_KEY=${keyText}${customApi ? ` TIMETRACK_API_URL=${base}` : ""} ;; esac`;

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Connect your agents</h1>
        <p className="text-gray-600">
          Every Claude Code or Codex session gets its own timer. Sessions that go quiet pause by themselves, and the agent can fix
          entries and build timesheets for you.
        </p>
      </div>

      <div className="inline-flex rounded-lg border border-gray-200 p-1 bg-white" role="group" aria-label="Agent">
        {(Object.keys(AGENT_NAMES) as Agent[]).map((a) => (
          <button
            key={a}
            type="button"
            aria-pressed={agent === a}
            onClick={() => choose(a)}
            className={`px-3 py-1.5 text-sm rounded-md ${
              agent === a ? "bg-gray-900 text-white" : "text-gray-700 hover:bg-gray-100"
            }`}
          >
            {AGENT_NAMES[a]}
          </button>
        ))}
      </div>

      <ol className="space-y-5">
        <li className="card p-5 space-y-3">
          <h2 className="font-semibold text-gray-900">1. Create an API key</h2>
          {token ? (
            <>
              <p className="text-sm text-gray-600">Copy it now — it won't be shown again.</p>
              <Snippet code={token} label="API key" />
            </>
          ) : (
            <>
              <p className="text-sm text-gray-600">The key lets {name} record time for you. Entries it creates are marked as AI work.</p>
              <button className="btn-primary" onClick={createKey}>
                Create key
              </button>
              {keyError && <p className="text-sm text-red-700">{keyError}</p>}
            </>
          )}
        </li>

        {agent === "claude_code" ? (
          <li className="card p-5 space-y-3">
            <h2 className="font-semibold text-gray-900">2. Install the Claude Code plugin</h2>
            <p className="text-sm text-gray-600">Run this in your terminal and paste your key when it asks:</p>
            <Snippet code="claude plugin install timetrack --marketplace alfredoreduarte/timetrack" label="Install command" />
            <p className="text-xs text-gray-500">
              Or inside Claude Code: <code>/plugin marketplace add alfredoreduarte/timetrack</code>, then{" "}
              <code>/plugin install timetrack@timetrack</code>. The plugin sends only the session id, folder and git repo — never
              prompts or code. Your last 30 days of sessions are imported on first run.
            </p>
          </li>
        ) : (
          <li className="card p-5 space-y-3">
            <h2 className="font-semibold text-gray-900">2. Install the Codex hooks</h2>
            <p className="text-sm text-gray-600">
              Add this line to <code>~/.zshrc</code> or <code>~/.bashrc</code> (not <code>~/.zshenv</code>) and open a new terminal.
              It sets your key in the shells you type in, not the ones Codex runs commands in:
            </p>
            <Snippet code={codexEnv} label="Shell profile lines" />
            <p className="text-sm text-gray-600">Then run this in that terminal:</p>
            <Snippet
              code={`curl -fsSL ${CODEX_INSTALL_URL} | ${customApi ? `TIMETRACK_API_URL=${base} ` : ""}sh`}
              label="Install command"
            />
            <p className="text-xs text-gray-500">
              It adds TimeTrack's hooks to <code>~/.codex/hooks.json</code> (your other hooks stay as they are) and the TimeTrack MCP
              server, and imports your last 30 days of Codex sessions. The hooks send only the session id, folder and git repo — never
              prompts or code.
            </p>
            <p className="text-sm text-gray-600">
              Recommended: keep your key out of the commands Codex runs. In <code>~/.codex/config.toml</code>, add it to{" "}
              <code>shell_environment_policy</code>'s exclude list, or add:
            </p>
            <Snippet code={'[shell_environment_policy]\nexclude = ["TIMETRACK_API_KEY"]'} label="Codex config lines" />
            <p className="text-xs text-gray-500">
              If it has a <code>[shell_environment_policy.filters]</code> table, add <code>TIMETRACK_API_KEY = "exclude"</code> there
              instead: Codex won't load a config that mixes filters with an exclude list.
            </p>
          </li>
        )}

        <li className="card p-5 space-y-3">
          <h2 className="font-semibold text-gray-900">
            3. {agent === "codex" ? "Trust the hooks and start a session" : "Start a Claude Code session"}
          </h2>
          {agent === "codex" && (
            <p className="text-sm text-gray-600">
              Start <code>codex</code> in any repository and run <code>/hooks</code> to trust the TimeTrack hooks. Codex skips new
              hooks until you do.
            </p>
          )}
          {connected ? (
            <p className="text-sm text-emerald-800 flex items-center gap-2">
              <CheckCircleIcon className="h-5 w-5 text-emerald-600" aria-hidden="true" />
              Connected — {sessions.length} {agent === "codex" ? "Codex" : "agent"} session{sessions.length === 1 ? "" : "s"} tracked.
              They appear on your dashboard.
            </p>
          ) : (
            <p className="text-sm text-gray-600" aria-live="polite">
              Waiting for your first session… open {name} in any repository.
              {imported > 0 && ` (${imported} past session${imported === 1 ? "" : "s"} imported so far.)`}
            </p>
          )}
        </li>
      </ol>

      <details className="card p-5">
        <summary className="font-medium text-gray-900 cursor-pointer">Other agents and manual setup</summary>
        <div className="mt-4 space-y-4 text-sm text-gray-700">
          <div className="space-y-2">
            <p>MCP only, in Claude Code:</p>
            <Snippet
              label="Claude Code MCP command"
              code={`claude mcp add --transport http timetrack ${base}/mcp \\\n  --header "Authorization: Bearer ${keyText}"`}
            />
          </div>
          <div className="space-y-2">
            <p>MCP only, in Codex (it reads the key from TIMETRACK_API_KEY):</p>
            <Snippet
              label="Codex MCP command"
              code={`codex mcp add timetrack --url ${base}/mcp \\\n  --bearer-token-env-var TIMETRACK_API_KEY`}
            />
          </div>
          <p>
            Cursor or any other client with HTTP MCP support: server URL <code>{base}/mcp</code>, header{" "}
            <code>Authorization: Bearer {keyText}</code>.
          </p>
          <div className="space-y-2">
            <p>Import past {name} sessions again (preview first):</p>
            <Snippet
              label="Import command"
              code={
                agent === "codex"
                  ? `TIMETRACK_API_URL=${base} TIMETRACK_API_KEY=${keyText} \\\n  node ~/.codex/timetrack/import-transcripts.mjs --agent codex --dry-run`
                  : `TIMETRACK_API_URL=${base} TIMETRACK_API_KEY=${keyText} \\\n  node ~/.claude/plugins/marketplaces/timetrack/plugins/timetrack/scripts/import-transcripts.mjs --dry-run`
              }
            />
          </div>
        </div>
      </details>
    </div>
  );
};

export default Integrations;
