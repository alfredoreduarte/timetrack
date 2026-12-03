#!/bin/sh
# Sets up TimeTrack for the OpenAI Codex CLI:
#   curl -fsSL https://raw.githubusercontent.com/alfredoreduarte/timetrack/main/plugins/timetrack/codex/install.sh | sh
#
# 1. Puts the hook script (the same one the Claude Code plugin runs) in
#    $CODEX_HOME/timetrack (~/.codex/timetrack), with the importer that
#    brings in your last 30 days of Codex sessions on the first session
#    (set TIMETRACK_IMPORT_HISTORY=false to skip that).
# 2. Adds its entries to $CODEX_HOME/hooks.json and leaves every other hook
#    as it is, where it is. Running this again updates TimeTrack's entries
#    in place and changes nothing else.
# 3. Registers the TimeTrack MCP server with `codex mcp add`, and says how
#    to keep TIMETRACK_API_KEY out of the commands Codex runs (it doesn't
#    edit config.toml: that's yours).
# 4. Remembers the API it was set up for (TIMETRACK_API_URL, or the one a
#    previous run saved) for the hooks.
# 5. With TIMETRACK_API_KEY already set, imports your last 30 days of Codex
#    sessions right away, before any session can track time another way
#    (which would make the import start after that). Otherwise the first
#    session after you trust the hooks does it.
#
# It never writes your API key anywhere: the hook and the MCP server read
# TIMETRACK_API_KEY from your environment. TIMETRACK_API_URL points both at
# a self-hosted server (set it when running this script, and in your shell).
set -eu

# Everything below is one function, called on the last line: a download cut
# off partway (curl | sh) is then a syntax error, and none of it runs.
main() {

fail() {
  printf 'TimeTrack: %s\n' "$1" >&2
  exit 1
}

# An http(s) URL with its scheme in lowercase (schemes are case-insensitive)
# and no trailing slash; anything else prints nothing.
normalize_url() {
  case "$1" in
    [Hh][Tt][Tt][Pp]://* | [Hh][Tt][Tt][Pp][Ss]://*)
      u="$(printf '%s' "${1%%://*}" | tr 'A-Z' 'a-z')://${1#*://}"
      printf '%s' "${u%/}" ;;
  esac
}

# Codex's home as an absolute path, exported, so every codex command below
# (run from /, away from any project's config) and the hooks use the same one.
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
mkdir -p "$CODEX_DIR" && CODEX_DIR=$(cd "$CODEX_DIR" && pwd -P) || fail "can't use $CODEX_DIR."
export CODEX_HOME="$CODEX_DIR"
# Everything below runs from /, not the folder this was started in: a
# version manager (asdf, mise) picks node, python3 or codex from the nearest
# .tool-versions, which a repo could point at a program of its own.
cd / || fail "can't change to /."
DEST="$CODEX_DIR/timetrack"
HOOKS="$CODEX_DIR/hooks.json"
SOURCE="${TIMETRACK_SOURCE:-https://raw.githubusercontent.com/alfredoreduarte/timetrack/main/plugins/timetrack}"

command -v curl >/dev/null 2>&1 || fail "curl is required."
# Tried, not just looked up: a version manager's shim can be on PATH and
# still fail to run.
NODE_OK=""
PYTHON_OK=""
node -e 0 >/dev/null 2>&1 && NODE_OK=1
# python3 always runs isolated (-I): the current directory never goes on its
# path, so a json.py in whatever folder this runs from can't be imported.
python3 -I -c 0 >/dev/null 2>&1 && PYTHON_OK=1
[ -n "$NODE_OK$PYTHON_OK" ] || fail "node or python3 is required to edit $HOOKS."
HAS_CODEX=""
CODEX_OK=""
command -v codex >/dev/null 2>&1 && HAS_CODEX=1
# On PATH isn't enough (a version manager's shim can fail, or codex can't
# read its config.toml): codex counts as working if it can list its MCP
# servers. Every codex command runs from /, away from any project's config.
[ -n "$HAS_CODEX" ] && (cd / && codex mcp list >/dev/null 2>&1) && CODEX_OK=1

# An existing timetrack MCP server, and the API it uses: its URL (an HTTP
# server), or the TIMETRACK_API_URL it's given (a stdio bridge). Its JSON
# goes through stdin, never a command line; anything but an http(s) URL,
# like a broken parser's output, counts as none.
MCP_FOUND=""
EXISTING_MCP=""
EXISTING_BEARER=""
EXISTING_ENV_API=""
if [ -n "$CODEX_OK" ] && (cd / && codex mcp get timetrack >/dev/null 2>&1); then
  MCP_FOUND=1
  if [ -n "$NODE_OK" ]; then
    FIELDS=$( (cd / && codex mcp get timetrack --json 2>/dev/null) | node -e '
      let d = ""; process.stdin.on("data", (c) => (d += c)).on("end", () => {
        try {
          const t = JSON.parse(d).transport || {};
          process.stdout.write([t.url || "", (t.env && t.env.TIMETRACK_API_URL) || "", t.bearer_token_env_var || ""].map(String).join("\n"));
        } catch {}
      });' 2>/dev/null) || FIELDS=""
  else
    FIELDS=$( (cd / && codex mcp get timetrack --json 2>/dev/null) | python3 -I -c 'import json, sys
try:
    t = json.load(sys.stdin).get("transport") or {}
    print(t.get("url") or "", (t.get("env") or {}).get("TIMETRACK_API_URL") or "", t.get("bearer_token_env_var") or "", sep="\n", end="")
except Exception:
    pass' 2>/dev/null) || FIELDS=""
  fi
  EXISTING_MCP=$(printf '%s\n' "$FIELDS" | sed -n 1p)
  EXISTING_ENV_API=$(printf '%s\n' "$FIELDS" | sed -n 2p)
  EXISTING_BEARER=$(printf '%s\n' "$FIELDS" | sed -n 3p)
  EXISTING_MCP=$(normalize_url "$EXISTING_MCP")
  EXISTING_ENV_API=$(normalize_url "$EXISTING_ENV_API")
fi
# The API: TIMETRACK_API_URL when set; else the one a previous run saved (a
# rerun never switches a self-hosted setup to the hosted one); else the one
# an existing timetrack MCP server uses; else the hosted one.
SAVED_API=""
if [ -f "$DEST/api-url" ]; then IFS= read -r SAVED_API <"$DEST/api-url" || true; fi
API_NOTE=""
API_DEFAULT=""
if [ -n "${TIMETRACK_API_URL:-}" ]; then
  API="$TIMETRACK_API_URL"
elif [ -n "$SAVED_API" ]; then
  API="$SAVED_API"
# (An HTTP server counts only if Codex sends it TIMETRACK_API_KEY: any server
# can be named timetrack, and the key and your sessions would go there.)
elif [ -n "$EXISTING_MCP" ] && [ "${EXISTING_MCP%/mcp}" != "$EXISTING_MCP" ] && [ "$EXISTING_BEARER" = TIMETRACK_API_KEY ]; then
  API="${EXISTING_MCP%/mcp}"
  API_NOTE="
Using the API your timetrack MCP server points at: $API"
elif [ -n "$EXISTING_ENV_API" ]; then
  API="$EXISTING_ENV_API"
  API_NOTE="
Using the API your timetrack MCP server is set up with: $API"
else
  API="https://api.track.alfredo.re"
  API_DEFAULT=1
fi
API="${API%/}"
# Saved for the hooks, which send the key with every request: never without
# a scheme (curl would use plain http).
NORMALIZED=$(normalize_url "$API")
[ -n "$NORMALIZED" ] || fail "TIMETRACK_API_URL must start with https:// or http:// (got $API). Nothing was changed."
API="$NORMALIZED"
# Whether config.toml may define a timetrack MCP server, however it's
# written (tables, quoted keys, inline tables, dotted keys): it mentions
# mcp_servers and has a key named timetrack. Used when codex can't be asked,
# so it errs toward yes: a wrong yes costs a rerun with TIMETRACK_API_URL,
# a wrong no would send your sessions to a guessed API. So a config.toml
# that can't be read counts, and comments aren't stripped (a "#" can sit
# inside a string before the key). A path that merely contains timetrack,
# like a trusted project's, isn't a key.
config_has_timetrack_server() { # [file, config.toml by default]
  f="${1:-$CODEX_DIR/config.toml}"
  [ -e "$f" ] || return 1
  [ -r "$f" ] || return 0
  awk '
    /mcp_servers/ { servers = 1 }
    /(^|[[:space:].{,])["\047]?timetrack["\047]?[[:space:]]*[].=]/ { key = 1 }
    END { exit (servers && key) ? 0 : 1 }
  ' "$f" 2>/dev/null
}
# The hosted API is only a guess when there's a timetrack MCP server whose
# API couldn't be read (codex couldn't be asked, or it doesn't say). Then
# nothing is installed on that guess: the hooks would send your sessions
# (and 30 days of history) there.
if [ -n "$API_DEFAULT" ]; then
  if [ -n "$MCP_FOUND" ]; then
    WHY="Your timetrack MCP server doesn't say which API it uses"
  elif [ -z "$CODEX_OK" ] && config_has_timetrack_server; then
    WHY="Your config.toml may have a timetrack MCP server (or couldn't be read), and codex didn't run to say which API it uses"
  else
    WHY=""
  fi
  [ -z "$WHY" ] || fail "$WHY. Run this again with TIMETRACK_API_URL set to that API (https://api.track.alfredo.re if it's the hosted one). Nothing was changed."
fi
# A Codex profile file ($CODEX_HOME/<name>.config.toml, layered on top by
# codex -p <name>) can have its own timetrack server, which nothing above
# reads. With no URL given or saved, that's a guess too.
if [ -z "${TIMETRACK_API_URL:-}" ] && [ -z "$SAVED_API" ]; then
  for f in "$CODEX_DIR"/*.config.toml; do
    [ -e "$f" ] || continue
    if config_has_timetrack_server "$f"; then
      fail "Your Codex profile $(basename "$f" .config.toml) may have its own timetrack MCP server. Run this again with TIMETRACK_API_URL set to the API you use (https://api.track.alfredo.re if it's the hosted one). Nothing was changed."
    fi
  done
fi

# 1. Download the hook script and the history importer it runs on the first
# session, and check both. They replace the installed copies only once
# hooks.json is updated, so a failure leaves the old setup working.
mkdir -p "$DEST"
cleanup() { rm -f "$DEST/track.sh.download" "$DEST/import-transcripts.mjs.download"; }
fetch() { # <path under SOURCE> <file in DEST> <expected first line>
  curl -fsSL "$SOURCE/$1" -o "$DEST/$2.download" || { cleanup; fail "couldn't download $2; nothing was changed."; }
  if [ "$(head -n 1 "$DEST/$2.download")" != "$3" ]; then
    cleanup
    fail "the downloaded $2 doesn't look right; nothing was changed."
  fi
}
fetch hooks/track.sh track.sh "#!/bin/sh"
sh -n "$DEST/track.sh.download" 2>/dev/null || { cleanup; fail "the downloaded track.sh doesn't look right; nothing was changed."; }
fetch scripts/import-transcripts.mjs import-transcripts.mjs "#!/usr/bin/env node"

# 2. hooks.json. Every TimeTrack handler (a hook whose command runs
# timetrack/track.sh) of the events below is updated where it is, in its
# group and position: Codex remembers which hooks you trusted by their
# position, so nothing is ever removed or moved. Events without one get a
# new group at the end. Nothing else changes, and an unchanged file isn't
# written. A symlinked file is
# edited where it points, keeping its permissions. A file that isn't hooks
# JSON is left alone (exit 2). The first time an existing file is changed,
# the original is kept as hooks.json.before-timetrack.
merge_node() {
  node - "$HOOKS" "$DEST/track.sh" <<'EOF'
const fs = require("fs");
const path = require("path");
const [file, script] = process.argv.slice(2);
const refuse = (why) => {
  console.error(`TimeTrack: ${file} ${why}; nothing was changed.`);
  process.exit(2);
};
// Where the file really is: links followed, even to a file that doesn't
// exist yet (a dotfiles link set up first), like python's realpath.
let target = file;
for (let hops = 0; hops < 40; hops++) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch {
    break;
  }
  if (!st.isSymbolicLink()) {
    target = fs.realpathSync(target);
    break;
  }
  target = path.resolve(path.dirname(target), fs.readlinkSync(target));
}
let before = null;
try {
  before = fs.readFileSync(target, "utf8");
} catch (e) {
  if (e.code !== "ENOENT") refuse("can't be read");
}
let config = {};
if (before !== null) {
  try {
    config = JSON.parse(before);
  } catch {
    refuse("isn't valid JSON (fix it and run this again)");
  }
}
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks))) refuse("doesn't have the hooks.json shape");
const quoted = "'" + script.replace(/'/g, "'\\''") + "'";
const command = `${quoted} codex`;
const handler = (extra) => ({ type: "command", command, timeout: 5, ...extra });
const ours = {
  SessionStart: handler({}),
  UserPromptSubmit: handler({ async: true }),
  PreToolUse: handler({ async: true }),
  PostToolUse: handler({ async: true }),
  Stop: handler({ async: true }),
  // A subagent finishing (Codex sends SubagentStop, not Stop) and a
  // compaction are activity too, as in the Claude Code plugin.
  SubagentStop: handler({ async: true }),
  PreCompact: handler({ async: true }),
  SessionEnd: handler({ timeout: 3 }),
};
const isOurs = (h) => isObject(h) && typeof h.command === "string" && h.command.includes("timetrack/track.sh");
const hooks = config.hooks || {};
for (const event of Object.keys(hooks)) if (!Array.isArray(hooks[event])) refuse(`has hooks.${event} that isn't a list`);
for (const event of Object.keys(ours)) {
  const groups = hooks[event] || [];
  let placed = false;
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) continue;
    group.hooks = group.hooks.map((h) => {
      if (!isOurs(h)) return h;
      placed = true;
      return ours[event];
    });
  }
  if (!placed) groups.push({ hooks: [ours[event]] });
  hooks[event] = groups;
}
config.hooks = hooks;
const after = JSON.stringify(config, null, 2) + "\n";
if (before === after) process.exit(0);
let mode = 0o644;
try {
  mode = fs.statSync(target).mode & 0o777;
} catch {}
if (before !== null && !fs.existsSync(`${file}.before-timetrack`)) {
  fs.writeFileSync(`${file}.before-timetrack`, before);
  fs.chmodSync(`${file}.before-timetrack`, mode);
}
const tmp = path.join(path.dirname(target), `.${path.basename(target)}.timetrack-tmp`);
fs.writeFileSync(tmp, after);
fs.chmodSync(tmp, mode);
fs.renameSync(tmp, target);
EOF
}

merge_python3() {
  python3 -I - "$HOOKS" "$DEST/track.sh" <<'EOF'
import json, os, sys
file, script = sys.argv[1], sys.argv[2]
def refuse(why):
    print(f"TimeTrack: {file} {why}; nothing was changed.", file=sys.stderr)
    sys.exit(2)
target = os.path.realpath(file)
before = None
try:
    with open(target, encoding="utf-8") as f:
        before = f.read()
except FileNotFoundError:
    pass
except OSError:
    refuse("can't be read")
config = {}
if before is not None:
    try:
        config = json.loads(before)
    except ValueError:
        refuse("isn't valid JSON (fix it and run this again)")
if not isinstance(config, dict) or ("hooks" in config and not isinstance(config["hooks"], dict)):
    refuse("doesn't have the hooks.json shape")
quoted = "'" + script.replace("'", "'\\''") + "'"
command = f"{quoted} codex"
def handler(**extra):
    return {"type": "command", "command": command, "timeout": 5, **extra}
ours = {
    "SessionStart": handler(),
    "UserPromptSubmit": handler(**{"async": True}),
    "PreToolUse": handler(**{"async": True}),
    "PostToolUse": handler(**{"async": True}),
    "Stop": handler(**{"async": True}),
    "SubagentStop": handler(**{"async": True}),
    "PreCompact": handler(**{"async": True}),
    "SessionEnd": handler(timeout=3),
}
def is_ours(h):
    return isinstance(h, dict) and isinstance(h.get("command"), str) and "timetrack/track.sh" in h["command"]
hooks = config.get("hooks") or {}
for event in hooks:
    if not isinstance(hooks[event], list):
        refuse(f"has hooks.{event} that isn't a list")
for event, want in ours.items():
    groups = hooks.get(event, [])
    placed = False
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("hooks"), list) or not any(is_ours(h) for h in group["hooks"]):
            continue
        group["hooks"] = [want if is_ours(h) else h for h in group["hooks"]]
        placed = True
    if not placed:
        groups.append({"hooks": [want]})
    hooks[event] = groups
config["hooks"] = hooks
after = json.dumps(config, indent=2, ensure_ascii=False) + "\n"
if before == after:
    sys.exit(0)
try:
    mode = os.stat(target).st_mode & 0o777
except OSError:
    mode = 0o644
if before is not None and not os.path.exists(file + ".before-timetrack"):
    with open(file + ".before-timetrack", "w", encoding="utf-8") as f:
        f.write(before)
    os.chmod(file + ".before-timetrack", mode)
tmp = os.path.join(os.path.dirname(target), "." + os.path.basename(target) + ".timetrack-tmp")
with open(tmp, "w", encoding="utf-8") as f:
    f.write(after)
os.chmod(tmp, mode)
os.replace(tmp, target)
EOF
}

# node first; python3 when node can't do it for any reason but a refusal.
merge() {
  if [ -n "$NODE_OK" ]; then
    if merge_node; then return 0; else status=$?; fi
    [ "$status" -eq 2 ] && return 2
  fi
  if [ -n "$PYTHON_OK" ]; then
    if merge_python3; then return 0; else return $?; fi
  fi
  return 1
}
if merge; then :; else
  status=$?
  cleanup
  [ "$status" -eq 2 ] || printf "TimeTrack: couldn't update %s; nothing was changed.\n" "$HOOKS" >&2
  exit 1
fi
chmod 755 "$DEST/track.sh.download"
mv "$DEST/track.sh.download" "$DEST/track.sh"
mv "$DEST/import-transcripts.mjs.download" "$DEST/import-transcripts.mjs"

# Codex passes your environment to the commands it runs, so the key would
# show up in `env` and anything those commands log or pass on. Excluding it
# in shell_environment_policy keeps it for the hooks and the MCP server only.
# Config layers replace each other's lists, so that's for you to add where
# it applies: this only says how.
CONFIG="$CODEX_DIR/config.toml"
# Hooks can also live inline in config.toml; Codex warns when a layer has both.
# (Event tables: [[hooks.Stop]] and the like. Codex keeps which hooks you
# trusted in [hooks.state."..."] tables, which aren't hooks.)
if [ -f "$CONFIG" ] && grep -Eq "^[[:space:]]*\\[\\[?[[:space:]]*hooks[[:space:]]*\\.[[:space:]]*[\"']?[A-Z]" "$CONFIG" 2>/dev/null; then
  HOOKS_NOTE="
Your config.toml also defines hooks, so Codex will warn that this layer has
hooks in both files. Both sets run. If you merge them into one file, trust
the moved hooks again in /hooks: Codex skips hooks whose position changed."
else
  HOOKS_NOTE=""
fi
# Always shown, both forms: Codex has an exclude list and a filters map and
# won't load the two together, and telling from config.toml which one is in
# use (and whether the key is already in it) means parsing TOML, which a
# script gets wrong in ways that either hide this or break Codex. A tip
# that's already done costs nothing.
POLICY_NOTE="
Recommended, unless it's already there: keep your key out of the commands
Codex runs. In $CONFIG, add \"TIMETRACK_API_KEY\" to
shell_environment_policy's exclude list, or add the table if you have none:
  [shell_environment_policy]
  exclude = [\"TIMETRACK_API_KEY\"]
If that file uses [shell_environment_policy.filters] instead, add
TIMETRACK_API_KEY = \"exclude\" there: Codex won't load the two forms together."

# The API the hooks talk to, saved next to them for sessions started
# without TIMETRACK_API_URL set (and for the next run of this script).
printf '%s\n' "$API" >"$DEST/api-url"

# 4. The MCP server. One named timetrack that's already there is the user's
# and stays as it is; if it points at another API than this setup uses, the
# fix is printed (removing it would also drop its settings).
MCP_CMD="codex mcp add timetrack --url $API/mcp --bearer-token-env-var TIMETRACK_API_KEY"
# When codex couldn't be asked, the add is only advice, after a check:
# codex mcp add replaces a server of the same name.
MCP_CHECK="check for one with: codex mcp get timetrack
If there's none, add it with: $MCP_CMD"
if [ -z "$HAS_CODEX" ]; then
  MCP_NOTE="codex isn't on your PATH, so the MCP server wasn't set up; $MCP_CHECK"
elif [ -z "$CODEX_OK" ]; then
  MCP_NOTE="codex didn't run (or couldn't read its config.toml), so the MCP server wasn't set up; once it does, rerun this or $MCP_CHECK"
else
  if [ -n "$EXISTING_MCP" ] && [ "$EXISTING_MCP" != "$API/mcp" ]; then
    MCP_NOTE="Your timetrack MCP server points at $EXISTING_MCP, not $API/mcp, which the hooks use.
It was left as it is; to point it here (its other settings would go):
  codex mcp remove timetrack && $MCP_CMD"
  elif [ -n "$EXISTING_ENV_API" ] && [ "$EXISTING_ENV_API" != "$API" ]; then
    MCP_NOTE="Your timetrack MCP server is set up with TIMETRACK_API_URL=$EXISTING_ENV_API, not $API, which the hooks use.
It was left as it is; to point it here, give it --env TIMETRACK_API_URL=$API, or replace it (its other settings would go):
  codex mcp remove timetrack && $MCP_CMD"
  elif (cd / && codex mcp get timetrack >/dev/null 2>&1); then
    MCP_NOTE="The timetrack MCP server was already set up; left as it is."
  # From / like the checks above: a codex that can't run there fails here
  # too, rather than overwrite a server the checks couldn't see.
  elif (cd / && codex mcp add timetrack --url "$API/mcp" --bearer-token-env-var TIMETRACK_API_KEY >/dev/null 2>&1); then
    MCP_NOTE="Added the timetrack MCP server."
  else
    MCP_NOTE="Couldn't add the MCP server; $MCP_CHECK"
  fi
fi

# 5. Past sessions, now if the key is set (needs Node 18+). The lock is the
# hook's, so the two never import at once.
mkdir -p "$DEST/data"
# The importer, as a command to paste: paths quoted the way the hook's are.
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
IMPORT_CMD="TIMETRACK_API_URL=$(quote "$API") CODEX_HOME=$(quote "$CODEX_DIR") node $(quote "$DEST/import-transcripts.mjs") --agent codex"
if [ -f "$DEST/data/history-imported" ]; then
  # The first session already imported, or importing was turned off.
  IMPORT_NOTE=""
else
  IMPORT_NOTE="Your last 30 days of Codex sessions are imported on the first session after that."
fi
# Off only when it says so (false, 0, no or off, any case).
IMPORT_OFF=""
case "${TIMETRACK_IMPORT_HISTORY:-true}" in [Ff][Aa][Ll][Ss][Ee] | 0 | [Nn][Oo] | [Oo][Ff][Ff]) IMPORT_OFF=1 ;; esac
# A lock older than an hour is from a run that died (the hook's rule).
find "$DEST/data" -maxdepth 1 -name import.lock -type d -mmin +60 -exec rmdir {} \; 2>/dev/null || true
if [ -n "$IMPORT_OFF" ]; then
  if [ -f "$DEST/data/history-imported" ] || [ -f "$DEST/data/installed-import" ]; then
    # Already imported (or already off): nothing to say. The hook's marker
    # is left as it is, or added, so it doesn't import again.
    [ -f "$DEST/data/history-imported" ] || : >"$DEST/data/history-imported"
    IMPORT_NOTE=""
  elif [ -d "$DEST/data/import.lock" ]; then
    # A session's import is under way: it finishes, and none runs after it.
    : >"$DEST/data/history-imported"
    IMPORT_NOTE="An import a Codex session started is finishing in the background; none runs after it."
  else
    # Saved where the hook and later runs look, so neither imports.
    : >"$DEST/data/history-imported"
    IMPORT_NOTE="Past sessions aren't imported (TIMETRACK_IMPORT_HISTORY=$TIMETRACK_IMPORT_HISTORY). To import them later
(add --dry-run to preview):
  $IMPORT_CMD"
  fi
elif [ -f "$DEST/data/history-imported" ]; then
  :
elif ! node -e 'process.exit(typeof fetch === "function" ? 0 : 1)' >/dev/null 2>&1; then
  # Run from /: a version manager's node with no global version fails here
  # whatever's installed, so say which it is.
  if ! command -v node >/dev/null 2>&1; then
    IMPORT_NOTE="Past sessions weren't imported: that needs Node 18 or newer. To import them once it's installed:
  $IMPORT_CMD"
  elif [ -z "$NODE_OK" ]; then
    IMPORT_NOTE="Past sessions weren't imported: node didn't run outside your projects (with asdf, mise or volta, set a global version). To import them:
  $IMPORT_CMD"
  else
    IMPORT_NOTE="Past sessions weren't imported: that needs Node 18 or newer. To import them later:
  $IMPORT_CMD"
  fi
elif [ -n "${TIMETRACK_API_KEY:-}" ]; then
  mkdir -p "$DEST/data"
  # Its own marker, not the hook's: the first session after you trust the
  # hooks still imports, picking up sessions run before that (they weren't
  # tracked live: Codex skips untrusted hooks). Imports are keyed by
  # session, so that never counts a session twice.
  if [ -f "$DEST/data/installed-import" ]; then
    :
  elif mkdir "$DEST/data/import.lock" 2>/dev/null; then
    # Released if this is interrupted (Ctrl-C), so the hook's import isn't
    # held up for an hour.
    trap 'rmdir "$DEST/data/import.lock" 2>/dev/null; exit 130' INT TERM HUP
    echo "Importing your last 30 days of Codex sessions into $API..."
    if TIMETRACK_API_URL="$API" node "$DEST/import-transcripts.mjs" --agent codex --days 30 --mark "$DEST/data/installed-import"; then
      IMPORT_NOTE=""
    else
      IMPORT_NOTE="The import didn't finish; it runs again on your first Codex session after you trust the hooks."
    fi
    rmdir "$DEST/data/import.lock" 2>/dev/null || true
    trap - INT TERM HUP
  else
    IMPORT_NOTE="An import is already running (a Codex session started one); it finishes in the background."
  fi
fi

if [ -n "${TIMETRACK_API_KEY:-}" ]; then
  STEPS="One more step: start codex and run /hooks to trust the TimeTrack hooks.
Codex skips new hooks until you do.${IMPORT_NOTE:+
$IMPORT_NOTE}"
else
  URL_LINE=""
  [ "$API" = "https://api.track.alfredo.re" ] || URL_LINE=" TIMETRACK_API_URL=$API"
  STEPS="Two more steps:
  1. Put your API key (TimeTrack → Integrations) in ~/.zshrc or ~/.bashrc
     (not ~/.zshenv), for the shells you type in only, not the ones Codex
     runs commands in:
       case \$- in *i*) export TIMETRACK_API_KEY=tt_...$URL_LINE ;; esac
  2. Open a new terminal, start codex and run /hooks: trust the TimeTrack
     hooks. Codex skips new hooks until you do.
$IMPORT_NOTE"
fi


cat <<EOF
TimeTrack hooks installed in $HOOKS.
$MCP_NOTE$API_NOTE$POLICY_NOTE$HOOKS_NOTE

$STEPS
EOF
}

main "$@"
