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

The OpenAI Codex CLI runs the same hook script.

1. Put your API key in `~/.zshrc` or `~/.bashrc` (not `~/.zshenv`, which
   every shell runs, including the ones Codex runs commands in) — create
   one in TimeTrack under **Integrations** — and open a new terminal:
   `export TIMETRACK_API_KEY=tt_...` The hook and the MCP server both read
   it from there; the script never writes it anywhere. (Self-hosting? Also
   set `TIMETRACK_API_URL`; the script also saves it for the hooks.)
2. Run:

   ```
   curl -fsSL https://raw.githubusercontent.com/alfredoreduarte/timetrack/main/plugins/timetrack/codex/install.sh | sh
   ```

3. Start `codex` and run `/hooks` to trust the TimeTrack hooks. Codex skips
   new hooks until you trust them, without a warning.

The script puts the hook and the history importer in `~/.codex/timetrack/`
and adds the hook's entries to `~/.codex/hooks.json`: your other hooks stay
as they are, the first time the file is changed the original is kept as
`hooks.json.before-timetrack`, and a symlinked `hooks.json` is edited where
it points. It adds the `timetrack` MCP server with `codex mcp add`. With the
key already set, it imports your last 30 days of Codex sessions right away
(needs Node 18+; `TIMETRACK_IMPORT_HISTORY=false` when running the script
turns importing off for good, the hook's too). The first
session after you trust the hooks imports again in the background, picking
up sessions you ran before trusting them; imports are keyed by session, so
nothing is counted twice. Running it again updates the
hook, and TimeTrack's entries where they are: nothing in the file is removed
or moved, so the hooks you trusted stay trusted. It needs `curl`, and `node`
or `python3`.

It also adds `TIMETRACK_API_KEY` to `shell_environment_policy.exclude` in
`~/.codex/config.toml`, which keeps the key out of the environment of the
commands Codex runs, so it doesn't show up in `env`, logs or anything those
commands start; the hooks and the MCP server still get it. Exclude lists
replace each other across Codex's config layers (a profile's or a project's
`.codex/config.toml` replaces the one in `~/.codex/config.toml`, which
replaces the system one in `/etc/codex/config.toml`). So if any config the
script can see already mentions `shell_environment_policy`, or `config.toml`
can't be written, it changes nothing and tells you to add `TIMETRACK_API_KEY`
to the list that applies yourself (repeating the system list's entries if you
start one in `~/.codex/config.toml`). It also warns when your shell exports
the key for every shell it starts, which would undo the exclusion. Your shell
profile is still a file an agent can read: if the key ever leaks, revoke it in
TimeTrack and create a new one.

Sessions then behave as described above: a timer per session, paused at the
last activity, stopped when the session ends, matched to a project by repo.
To import past sessions again, preview first:
`node ~/.codex/timetrack/import-transcripts.mjs --agent codex --dry-run`
(with `TIMETRACK_API_URL` set; add `--include-tracked` to import time that
was already tracked another way, e.g. through the MCP tools). Codex has no
published prices for its models here, so Codex sessions carry no AI usage
cost lines. To remove it: delete `~/.codex/timetrack`, remove the entries
that run `timetrack/track.sh` from `~/.codex/hooks.json`, run
`codex mcp remove timetrack`, then start `codex` and run `/hooks` to trust
your remaining hooks again: Codex skips hooks whose position in the file
changed, without a warning.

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
