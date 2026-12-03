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
# 3. Keeps TIMETRACK_API_KEY out of the environment of the commands Codex
#    runs (shell_environment_policy.exclude in $CODEX_HOME/config.toml), so
#    it doesn't show up in `env`, logs or child processes; the hooks and the
#    MCP server still get it. (Your shell profile is still a file an agent
#    can read: if the key ever leaks, revoke it in TimeTrack.)
# 4. Registers the TimeTrack MCP server with `codex mcp add`.
# 5. With TIMETRACK_API_KEY already set, imports your last 30 days of Codex
#    sessions right away, before any session can track time another way
#    (which would make the import start after that). Otherwise the first
#    session after you trust the hooks does it.
#
# It never writes your API key anywhere: the hook and the MCP server read
# TIMETRACK_API_KEY from your environment. TIMETRACK_API_URL points both at
# a self-hosted server (set it when running this script, and in your shell).
set -eu

CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
DEST="$CODEX_DIR/timetrack"
HOOKS="$CODEX_DIR/hooks.json"
SOURCE="${TIMETRACK_SOURCE:-https://raw.githubusercontent.com/alfredoreduarte/timetrack/main/plugins/timetrack}"
API="${TIMETRACK_API_URL:-https://api.track.alfredo.re}"
API="${API%/}"

fail() {
  printf 'TimeTrack: %s\n' "$1" >&2
  exit 1
}

command -v curl >/dev/null 2>&1 || fail "curl is required."
# Tried, not just looked up: a version manager's shim can be on PATH and
# still fail to run.
NODE_OK=""
PYTHON_OK=""
node -e 0 >/dev/null 2>&1 && NODE_OK=1
python3 -c 0 >/dev/null 2>&1 && PYTHON_OK=1
[ -n "$NODE_OK$PYTHON_OK" ] || fail "node or python3 is required to edit $HOOKS."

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
  python3 - "$HOOKS" "$DEST/track.sh" <<'EOF'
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

# 3. Codex passes your environment to the commands it runs, so the key would
# show up in `env` and anything those commands log or pass on. Excluding it
# there keeps it for the hooks and the MCP server only. A config.toml that
# already sets a top-level shell_environment_policy is left alone, with a
# note: only a TOML parser could edit it safely. Keys may be quoted in TOML.
CONFIG="$CODEX_DIR/config.toml"
Q="[\"']?"
POLICY_RE="^[[:space:]]*(\\[[[:space:]]*${Q}shell_environment_policy${Q}[[:space:]]*[].]|${Q}shell_environment_policy${Q}[[:space:]]*[.=])"
EXCLUDE_RE="^[[:space:]]*(${Q}shell_environment_policy${Q}[[:space:]]*\\.[[:space:]]*)?${Q}exclude${Q}[[:space:]]*="
POLICY_NOTE=""
if [ -f "$CONFIG" ] && grep -Eq "$POLICY_RE" "$CONFIG"; then
  if ! grep -E "$EXCLUDE_RE" "$CONFIG" | grep -q 'TIMETRACK_API_KEY'; then
    POLICY_NOTE="
Your config.toml sets a shell_environment_policy, so it was left as it is.
Add \"TIMETRACK_API_KEY\" to its exclude list, to keep your key out of the
environment of the commands Codex runs."
  fi
else
  BACKUP="$DEST/config.toml.before-timetrack-edit"
  [ -f "$CONFIG" ] && cp "$CONFIG" "$BACKUP"
  # Starts on a line of its own even if the file doesn't end with a newline.
  if [ -s "$CONFIG" ] && [ -n "$(tail -c 1 "$CONFIG")" ]; then echo >>"$CONFIG"; fi
  cat >>"$CONFIG" <<'EOF'

# Added by TimeTrack: keeps your TimeTrack key out of the environment of the
# commands Codex runs.
[shell_environment_policy]
exclude = ["TIMETRACK_API_KEY"]
EOF
  # A config this script misread would no longer load; where python3 can
  # parse TOML, check, and put the original back if it doesn't.
  if python3 -c 'import tomllib' >/dev/null 2>&1 \
    && ! python3 -c 'import sys, tomllib; tomllib.load(open(sys.argv[1], "rb"))' "$CONFIG" >/dev/null 2>&1; then
    if [ -f "$BACKUP" ]; then cat "$BACKUP" >"$CONFIG"; else rm -f "$CONFIG"; fi
    POLICY_NOTE="
TimeTrack couldn't add its shell_environment_policy to your config.toml,
which was left as it was. Add \"TIMETRACK_API_KEY\" to its exclude list, to
keep your key out of the environment of the commands Codex runs."
  fi
  rm -f "$BACKUP"
fi
# Profiles, and an admin's system config, that set their own exclude list
# replace this one when they apply: say so. (A project's .codex/config.toml
# can do the same; the README says it.)
OTHERS=""
for f in "$CODEX_DIR"/*.config.toml /etc/codex/config.toml; do
  if [ -f "$f" ] && [ "$f" != "$CONFIG" ] && grep -Eq "$EXCLUDE_RE" "$f"; then
    OTHERS="$OTHERS
  $f"
  fi
done
if [ -f "$CONFIG" ] && grep -Eq "^[[:space:]]*\\[[[:space:]]*${Q}profiles${Q}[[:space:]]*\\..*shell_environment_policy" "$CONFIG"; then
  OTHERS="$OTHERS
  $CONFIG (a profile's policy)"
fi
if [ -n "$OTHERS" ]; then
  POLICY_NOTE="$POLICY_NOTE
These set their own shell_environment_policy, which replaces TimeTrack's
exclude list whenever they apply; add \"TIMETRACK_API_KEY\" to theirs too:$OTHERS"
fi

# 4. The MCP server, unless one named timetrack is already there.
MCP_CMD="codex mcp add timetrack --url $API/mcp --bearer-token-env-var TIMETRACK_API_KEY"
if command -v codex >/dev/null 2>&1; then
  if codex mcp get timetrack >/dev/null 2>&1; then
    MCP_NOTE="The timetrack MCP server was already set up; left as it is."
  elif codex mcp add timetrack --url "$API/mcp" --bearer-token-env-var TIMETRACK_API_KEY >/dev/null 2>&1; then
    MCP_NOTE="Added the timetrack MCP server."
  else
    MCP_NOTE="Couldn't add the MCP server; run: $MCP_CMD"
  fi
else
  MCP_NOTE="codex isn't on your PATH; to add the MCP server, run: $MCP_CMD"
fi

# 5. Past sessions, now if the key is set (needs Node 18+). The lock is the
# hook's, so the two never import at once.
IMPORT_NOTE="Your last 30 days of Codex sessions are imported on the first session after that."
if [ "${TIMETRACK_IMPORT_HISTORY:-true}" != "true" ]; then
  IMPORT_NOTE=""
elif ! node -e 'process.exit(typeof fetch === "function" ? 0 : 1)' >/dev/null 2>&1; then
  IMPORT_NOTE="Past sessions aren't imported: that needs Node 18 or newer."
elif [ -n "${TIMETRACK_API_KEY:-}" ]; then
  mkdir -p "$DEST/data"
  # Its own marker, not the hook's: the first session after you trust the
  # hooks still imports, picking up sessions run before that (they weren't
  # tracked live: Codex skips untrusted hooks). Imports are keyed by
  # session, so that never counts a session twice.
  if [ -f "$DEST/data/installed-import" ]; then
    IMPORT_NOTE=""
  elif mkdir "$DEST/data/import.lock" 2>/dev/null; then
    echo "Importing your last 30 days of Codex sessions..."
    if TIMETRACK_API_URL="$API" node "$DEST/import-transcripts.mjs" --agent codex --days 30 --mark "$DEST/data/installed-import"; then
      IMPORT_NOTE=""
    else
      IMPORT_NOTE="The import didn't finish; it runs again on your first Codex session."
    fi
    rmdir "$DEST/data/import.lock" 2>/dev/null || true
  fi
fi

if [ -n "${TIMETRACK_API_KEY:-}" ]; then
  STEPS="One more step: start codex and run /hooks to trust the TimeTrack hooks.
Codex skips new hooks until you do.${IMPORT_NOTE:+
$IMPORT_NOTE}"
else
  URL_LINE=""
  [ "$API" = "https://api.track.alfredo.re" ] || URL_LINE="
       export TIMETRACK_API_URL=$API"
  STEPS="Two more steps:
  1. Put your API key (TimeTrack → Integrations) in your shell profile, e.g. ~/.zshrc:
       export TIMETRACK_API_KEY=tt_...$URL_LINE
  2. Open a new terminal, start codex and run /hooks: trust the TimeTrack
     hooks. Codex skips new hooks until you do.
$IMPORT_NOTE"
fi

cat <<EOF
TimeTrack hooks installed in $HOOKS.
$MCP_NOTE$POLICY_NOTE

$STEPS
EOF
