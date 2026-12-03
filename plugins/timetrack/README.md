# TimeTrack for Claude Code and Codex

Bill every Claude Code or Codex session without thinking about it. Each
session gets its own timer, parallel sessions run side by side, and a session
that goes quiet stops billing on its own. (Using Codex? See [Codex](#codex).)

## Install

```
claude plugin install timetrack --marketplace alfredoreduarte/timetrack
```

Run it in your terminal. Inside a session the equivalent is
`/plugin marketplace add alfredoreduarte/timetrack`, then `/plugin install timetrack@timetrack`.

Claude Code asks for your **TimeTrack API key** — create one in TimeTrack under
**Settings → API keys**. It is stored in your system keychain.

## What happens

- **Session start** — a timer starts for this session. If the repository is
  linked to a project, the time goes to that client; otherwise the agent is
  told the timer id so it can assign a project when you mention one, and
  TimeTrack remembers the repository.
- **While the agent works** — prompts and tool calls are heartbeats. After 15
  minutes without one (configurable in TimeTrack), the timer pauses *at the
  last activity*, so nothing is billed overnight. The next prompt resumes it.
  If *you* pause or stop it (in TimeTrack or by asking Claude), it stays that
  way until you resume it or reopen the session with `--resume`; `/compact`
  never restarts it. `/clear` starts a fresh conversation, which TimeTrack
  tracks as new work.
- **Session end** — the timer stops.
- **First session after install** — your last 30 days of Claude Code sessions
  are imported in the background (turn off "Import past sessions" in
  `/config` to skip). If that fails (offline, say), it retries next session.
  Re-imports never touch sessions that were tracked live or that you edited.

The `timetrack` MCP server lets Claude manage time for you: pause or resume
timers, fix or backfill past entries, log notes for the client, and build
timesheets.

## Commands

| Command | What it does |
|---|---|
| `/timetrack:status` | This session's timer, other parallel timers, your plan |
| `/timetrack:note [text]` | Log what was done — appears on the client's timesheet |
| `/timetrack:timesheet [period] [project]` | Client-ready Markdown timesheet |
| `/timetrack:import [days]` | Preview and import older sessions |
| `/timetrack:invoice [project] [period]` | Issue a numbered invoice (Pro) and get its link |

## Codex

The OpenAI Codex CLI runs the same hook script. Install it with:

```
curl -fsSL https://raw.githubusercontent.com/alfredoreduarte/timetrack/main/plugins/timetrack/codex/install.sh | sh
```

The script puts the hook and the history importer in `~/.codex/timetrack/`, adds its entries to
`~/.codex/hooks.json` (your other hooks stay as they are; the first time the
file is changed, the original is kept as `hooks.json.before-timetrack`) and
adds the `timetrack` MCP server with `codex mcp add`. Running it again
updates the hook, and TimeTrack's entries in place: nothing else in the file
moves or changes, so the hooks you trusted stay trusted. A symlinked
`hooks.json` is edited where it points. It also adds `TIMETRACK_API_KEY` to
`shell_environment_policy.exclude` in `~/.codex/config.toml`, so the shells
Codex runs commands in (and so the model) can't read your key; the hooks and
the MCP server still get it. If your config already sets a
`shell_environment_policy`, it's left alone and the script tells you what to
add. It needs `curl`, and `node` or
`python3`.

Then:

1. Put your API key in your shell profile (`~/.zshrc`, `~/.bashrc`) — create
   one in TimeTrack under **Integrations**: `export TIMETRACK_API_KEY=tt_...`
   The hook and the MCP server both read it from there; the script never
   writes it anywhere. (Self-hosting? Also set `TIMETRACK_API_URL`, and
   when you run the script.)
2. Open a new terminal, start `codex` and run `/hooks` to trust the TimeTrack
   hooks. Codex skips new hooks until you trust them, without a warning.

Sessions then behave as described above: a timer per session, paused at the
last activity, stopped when the session ends, matched to a project by repo.
On the first session, your last 30 days of Codex sessions are imported in the
background (needs Node 18+; set `TIMETRACK_IMPORT_HISTORY=false` to skip it).
To import again, preview first:
`node ~/.codex/timetrack/import-transcripts.mjs --agent codex --dry-run`
(with `TIMETRACK_API_URL` set). Codex has no published prices for its
models here, so Codex sessions carry no AI usage cost lines. To remove it: delete
`~/.codex/timetrack`, remove the entries that run `timetrack/track.sh` from
`~/.codex/hooks.json`, and run `codex mcp remove timetrack`.

## Privacy

The hook sends only the hook event name, the session id, the working
directory, how the session started (startup, resume, …), which agent it is
(Claude Code or Codex), and the repo's git remote (any credentials in it
stripped) and branch. The importer sends session
ids, the working directory, the git remote (credentials stripped) and branch,
activity timestamps and token counts per model. Your API key is
never put on a command line. **Prompts,
messages, tool input/output and code never leave your machine.** Every hook
request has a short timeout and the hook always exits successfully, so
TimeTrack can never block or break a session.
