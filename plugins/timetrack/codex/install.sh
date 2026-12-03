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
# 3. Keeps TIMETRACK_API_KEY out of the shells Codex runs commands in
#    (shell_environment_policy.exclude in $CODEX_HOME/config.toml), so the
#    model can't read the key; the hooks and the MCP server still get it.
# 4. Registers the TimeTrack MCP server with `codex mcp add`.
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

# 2. hooks.json. Each TimeTrack handler (a hook whose command runs
# timetrack/track.sh) is replaced where it is, in its group and position:
# Codex remembers which hooks you trusted by their position. Events without
# one get a new group at the end; extra copies are removed. Nothing else
# moves or changes, and an unchanged file isn't written. A symlinked file is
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
for (const event of new Set([...Object.keys(hooks), ...Object.keys(ours)])) {
  const groups = hooks[event] || [];
  const want = Object.prototype.hasOwnProperty.call(ours, event) ? ours[event] : null;
  let placed = false;
  const out = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) {
      out.push(group);
      continue;
    }
    const kept = [];
    for (const h of group.hooks) {
      if (!isOurs(h)) kept.push(h);
      else if (want && !placed) {
        kept.push(want);
        placed = true;
      }
    }
    if (kept.length > 0) out.push({ ...group, hooks: kept });
  }
  if (want && !placed) out.push({ hooks: [want] });
  if (out.length > 0 || groups.length === 0) hooks[event] = out;
  else delete hooks[event];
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
for event in list(dict.fromkeys([*hooks, *ours])):
    groups = hooks.get(event, [])
    want = ours.get(event)
    placed = False
    out = []
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("hooks"), list) or not any(is_ours(h) for h in group["hooks"]):
            out.append(group)
            continue
        kept = []
        for h in group["hooks"]:
            if not is_ours(h):
                kept.append(h)
            elif want is not None and not placed:
                kept.append(want)
                placed = True
        if kept:
            out.append({**group, "hooks": kept})
    if want is not None and not placed:
        out.append({"hooks": [want]})
    if out or not groups:
        hooks[event] = out
    else:
        del hooks[event]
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

# 3. Codex passes your environment to the shells it runs commands in, so the
# model could read the key (e.g. by running `env`). Excluding it there keeps
# it for the hooks and the MCP server only. A config.toml that already sets
# a shell_environment_policy is left alone, with a note: only a TOML parser
# could edit it safely.
CONFIG="$CODEX_DIR/config.toml"
if [ -f "$CONFIG" ] && grep -q 'shell_environment_policy' "$CONFIG"; then
  if grep -E 'exclude' "$CONFIG" | grep -q 'TIMETRACK_API_KEY'; then
    POLICY_NOTE=""
  else
    POLICY_NOTE="
Your config.toml sets a shell_environment_policy, so it was left as it is.
Add \"TIMETRACK_API_KEY\" to its exclude list, so commands Codex runs can't
read your key."
  fi
else
  # Starts on a line of its own even if the file doesn't end with a newline.
  if [ -s "$CONFIG" ] && [ -n "$(tail -c 1 "$CONFIG")" ]; then echo >>"$CONFIG"; fi
  cat >>"$CONFIG" <<'EOF'

# Added by TimeTrack: commands Codex runs can't read your TimeTrack key.
[shell_environment_policy]
exclude = ["TIMETRACK_API_KEY"]
EOF
  POLICY_NOTE=""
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

URL_LINE=""
[ "$API" = "https://api.track.alfredo.re" ] || URL_LINE="
       export TIMETRACK_API_URL=$API"
cat <<EOF
TimeTrack hooks installed in $HOOKS.
$MCP_NOTE$POLICY_NOTE

Two more steps:
  1. Put your API key (TimeTrack → Integrations) in your shell profile, e.g. ~/.zshrc:
       export TIMETRACK_API_KEY=tt_...$URL_LINE
  2. Open a new terminal, start codex and run /hooks: trust the TimeTrack
     hooks. Codex skips new hooks until you do.
EOF
