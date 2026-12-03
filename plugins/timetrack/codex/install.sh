#!/bin/sh
# Sets up TimeTrack for the OpenAI Codex CLI:
#   curl -fsSL https://raw.githubusercontent.com/alfredoreduarte/timetrack/main/plugins/timetrack/codex/install.sh | sh
#
# 1. Puts the hook script (the same one the Claude Code plugin runs) in
#    $CODEX_HOME/timetrack (~/.codex/timetrack), with the importer that
#    brings in your last 30 days of Codex sessions on the first session
#    (set TIMETRACK_IMPORT_HISTORY=false to skip that).
# 2. Adds its entries to $CODEX_HOME/hooks.json, keeping every other hook
#    there. Running this again replaces TimeTrack's entries, nothing else.
# 3. Registers the TimeTrack MCP server with `codex mcp add`.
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
if command -v node >/dev/null 2>&1; then
  MERGE=node
elif command -v python3 >/dev/null 2>&1; then
  MERGE=python3
else
  fail "node or python3 is required to edit $HOOKS."
fi

# 1. The hook script and the history importer it runs on the first session,
# each checked before it replaces a working one.
mkdir -p "$DEST"
fetch() { # <path under SOURCE> <file in DEST> <expected first line>
  TMP="$DEST/$2.download"
  curl -fsSL "$SOURCE/$1" -o "$TMP" || { rm -f "$TMP"; fail "couldn't download $2."; }
  if [ "$(head -n 1 "$TMP")" != "$3" ]; then
    rm -f "$TMP"
    fail "the downloaded $2 doesn't look right; it was left as it was."
  fi
}
fetch hooks/track.sh track.sh "#!/bin/sh"
sh -n "$TMP" 2>/dev/null || { rm -f "$TMP"; fail "the downloaded track.sh doesn't look right; it was left as it was."; }
chmod 755 "$TMP"
mv "$TMP" "$DEST/track.sh"
fetch scripts/import-transcripts.mjs import-transcripts.mjs "#!/usr/bin/env node"
mv "$TMP" "$DEST/import-transcripts.mjs"

# 2. hooks.json: drop earlier TimeTrack entries (any hook whose command runs
# timetrack/track.sh), add the current ones, write it back atomically. A
# file that isn't valid hooks JSON is left alone. The first time an existing
# file is changed, a copy is kept as hooks.json.before-timetrack.
merge_node() {
  node - "$HOOKS" "$DEST/track.sh" <<'EOF'
const fs = require("fs");
const [file, script] = process.argv.slice(2);
let config = {};
if (fs.existsSync(file)) {
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    console.error(`TimeTrack: ${file} isn't valid JSON; fix it and run this again.`);
    process.exit(2);
  }
}
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks))) {
  console.error(`TimeTrack: ${file} doesn't have the hooks.json shape; nothing was changed.`);
  process.exit(2);
}
const quoted = "'" + script.replace(/'/g, "'\\''") + "'";
const command = `${quoted} codex`;
const hook = (extra) => ({ type: "command", command, timeout: 5, ...extra });
const ours = {
  SessionStart: [{ hooks: [hook({})] }],
  UserPromptSubmit: [{ hooks: [hook({ async: true })] }],
  PreToolUse: [{ hooks: [hook({ async: true })] }],
  PostToolUse: [{ hooks: [hook({ async: true })] }],
  Stop: [{ hooks: [hook({ async: true })] }],
  SessionEnd: [{ hooks: [hook({ timeout: 3 })] }],
};
const isOurs = (group) =>
  isObject(group) &&
  Array.isArray(group.hooks) &&
  group.hooks.some((h) => isObject(h) && typeof h.command === "string" && h.command.includes("timetrack/track.sh"));
const hooks = config.hooks || {};
for (const event of Object.keys(hooks)) {
  if (!Array.isArray(hooks[event])) {
    console.error(`TimeTrack: hooks.${event} in ${file} isn't a list; nothing was changed.`);
    process.exit(2);
  }
  hooks[event] = hooks[event].filter((group) => !isOurs(group));
  if (hooks[event].length === 0) delete hooks[event];
}
for (const [event, groups] of Object.entries(ours)) hooks[event] = [...(hooks[event] || []), ...groups];
config.hooks = hooks;
const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
const after = JSON.stringify(config, null, 2) + "\n";
if (before === after) process.exit(0);
if (before !== null && !fs.existsSync(`${file}.before-timetrack`)) fs.writeFileSync(`${file}.before-timetrack`, before);
fs.writeFileSync(`${file}.timetrack-tmp`, after);
fs.renameSync(`${file}.timetrack-tmp`, file);
EOF
}

merge_python3() {
  python3 - "$HOOKS" "$DEST/track.sh" <<'EOF'
import json, os, sys
file, script = sys.argv[1], sys.argv[2]
config = {}
if os.path.exists(file):
    try:
        with open(file, encoding="utf-8") as f:
            config = json.load(f)
    except ValueError:
        print(f"TimeTrack: {file} isn't valid JSON; fix it and run this again.", file=sys.stderr)
        sys.exit(2)
if not isinstance(config, dict) or ("hooks" in config and not isinstance(config["hooks"], dict)):
    print(f"TimeTrack: {file} doesn't have the hooks.json shape; nothing was changed.", file=sys.stderr)
    sys.exit(2)
quoted = "'" + script.replace("'", "'\\''") + "'"
command = f"{quoted} codex"
def hook(**extra):
    return {"type": "command", "command": command, "timeout": 5, **extra}
ours = {
    "SessionStart": [{"hooks": [hook()]}],
    "UserPromptSubmit": [{"hooks": [hook(**{"async": True})]}],
    "PreToolUse": [{"hooks": [hook(**{"async": True})]}],
    "PostToolUse": [{"hooks": [hook(**{"async": True})]}],
    "Stop": [{"hooks": [hook(**{"async": True})]}],
    "SessionEnd": [{"hooks": [hook(timeout=3)]}],
}
def is_ours(group):
    return (
        isinstance(group, dict)
        and isinstance(group.get("hooks"), list)
        and any(isinstance(h, dict) and isinstance(h.get("command"), str) and "timetrack/track.sh" in h["command"] for h in group["hooks"])
    )
hooks = config.get("hooks") or {}
for event in list(hooks):
    if not isinstance(hooks[event], list):
        print(f"TimeTrack: hooks.{event} in {file} isn't a list; nothing was changed.", file=sys.stderr)
        sys.exit(2)
    hooks[event] = [g for g in hooks[event] if not is_ours(g)]
    if not hooks[event]:
        del hooks[event]
for event, groups in ours.items():
    hooks[event] = hooks.get(event, []) + groups
config["hooks"] = hooks
before = None
if os.path.exists(file):
    with open(file, encoding="utf-8") as f:
        before = f.read()
after = json.dumps(config, indent=2, ensure_ascii=False) + "\n"
if before == after:
    sys.exit(0)
if before is not None and not os.path.exists(file + ".before-timetrack"):
    with open(file + ".before-timetrack", "w", encoding="utf-8") as f:
        f.write(before)
with open(file + ".timetrack-tmp", "w", encoding="utf-8") as f:
    f.write(after)
os.replace(file + ".timetrack-tmp", file)
EOF
}

"merge_$MERGE" || exit 1

# 3. The MCP server, unless one named timetrack is already there.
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

URL_LINE=""
[ "$API" = "https://api.track.alfredo.re" ] || URL_LINE="
       export TIMETRACK_API_URL=$API"
cat <<EOF
TimeTrack hooks installed in $HOOKS.
$MCP_NOTE

Two more steps:
  1. Put your API key (TimeTrack → Integrations) in your shell profile, e.g. ~/.zshrc:
       export TIMETRACK_API_KEY=tt_...$URL_LINE
  2. Open a new terminal, start codex and run /hooks: trust the TimeTrack
     hooks. Codex skips new hooks until you do.
EOF
