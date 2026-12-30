#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
CONFIG="$REPO/openbio/opencode.jsonc"
SKILL="$REPO/openbio/skills/csr/SKILL.md"

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"
oc_ver=$(opencode --version 2>/dev/null || echo "missing")
if [ "$oc_ver" != "1.19.6" ]; then
  fail "opencode CLI pinned to 1.19.6 (got $oc_ver)"
  exit "$FAIL"
fi

TMP="$(mktemp -d /tmp/opencode/m5b-check.XXXXXX)"
PID=""
cleanup() {
  if [ -n "$PID" ]; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  sleep 0.2
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

# Row 1: config entry, resolver default, timeout, and standing skill path.
config_row=$(python3 - "$CONFIG" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        config = json.load(handle)
except Exception as error:
    print("unreadable: %s" % error)
    raise SystemExit(0)
entry = (config.get("mcp") or {}).get("opendossier")
if not isinstance(entry, dict):
    print("missing")
    raise SystemExit(0)
ok = (
    entry.get("type") == "local"
    and entry.get("enabled") is True
    and entry.get("command") == ["/home/filmon/Projects/opendossier/bin/opendossier-mcp"]
    and entry.get("timeout") == 600000
    and entry.get("environment") == {
        "OPENDOSSIER_WORKSPACE_ROOT": "/home/filmon/Projects/openbio-workspace"
    }
    and config.get("skills", {}).get("paths") == [
        "/home/filmon/Projects/openbio/openbio/skills"
    ]
)
print("ok" if ok else json.dumps(entry, sort_keys=True))
PY
)
if [ "$config_row" = "ok" ]; then
  pass "opendossier MCP is enabled (local absolute command, 10-minute timeout, default workspace env) with standing skills path"
else
  fail "opendossier MCP is enabled (local absolute command, 10-minute timeout, default workspace env) with standing skills path ($config_row)"
fi

# Row 2: skill document has the full file-format contract and OpenBio label.
if [ -f "$SKILL" ]; then
  skill_markers=$(python3 - "$SKILL" <<'PY'
import sys
text = open(sys.argv[1], encoding="utf-8").read()
needles = [
    "name: csr", "Send to Agent →", "study.yaml", "results.json",
    "tables/<table_id>.json", "figures/<figure_id>.json",
    "sections/<chapter>.md", "narratives.json", "{{claim:", "{{pvalue:",
    "{{narr:", "{{table:", "{{tableref:", "{{figure:",
    "opendossier_inspect_study", "opendossier_check_csr",
    "opendossier_build_csr", "protocol_numbers_allowlist",
]
missing = [item for item in needles if item not in text]
print("ok" if not missing else "missing: " + ", ".join(missing))
PY
)
  if [ "$skill_markers" = "ok" ]; then
    pass "standing CSR skill file exists with complete content formats, placeholders, MCP tool names, and OpenBio handoff label"
  else
    fail "standing CSR skill file exists with complete content formats, placeholders, MCP tool names, and OpenBio handoff label ($skill_markers)"
  fi
else
  fail "standing CSR skill file exists at openbio/skills/csr/SKILL.md"
fi

# Prepare isolated pinned v1.19.6 server running from a separate study folder
# outside the openbio repository, with the real skill directory and config.
mkdir -p "$TMP/work/study_a" "$TMP/data" "$TMP/state" "$TMP/cache" "$TMP/home"
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
(
  cd "$TMP/work/study_a" &&
    exec env -u PLAYWRIGHT_BROWSERS_PATH \
      -u OPENCODE_SERVER_PASSWORD \
      -u OPENCODE_SERVER_USERNAME \
      HOME="$TMP/home" \
      XDG_DATA_HOME="$TMP/data" \
      XDG_STATE_HOME="$TMP/state" \
      XDG_CACHE_HOME="$TMP/cache" \
      OPENCODE_CONFIG="$CONFIG" \
      opencode serve --port "$PORT" --hostname 127.0.0.1 >"$TMP/server.log" 2>&1
) &
PID=$!

API=""
for _ in $(seq 1 80); do
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  code=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" \
    "http://127.0.0.1:$PORT/global/health" || echo 000)
  if [ "$code" = "200" ]; then
    API="http://127.0.0.1:$PORT"
    break
  fi
  sleep 0.25
done

if [ -z "$API" ]; then
  fail "isolated pinned server starts from a separate study folder with openbio/opencode.jsonc"
  tail -n 20 "$TMP/server.log" 2>/dev/null
  exit "$FAIL"
fi
pass "isolated pinned server starts from a separate study folder with openbio/opencode.jsonc"

# Row 3: native cross-workspace skill discovery and file access.
sleep 2
curl -s --max-time 5 --noproxy '*' "$API/skill" > "$TMP/skills.json" || true
curl -s --max-time 5 --noproxy '*' "$API/mcp" > "$TMP/mcp.json" || true
skill_row=$(python3 - "$TMP/skills.json" "$TMP/mcp.json" "$SKILL" <<'PY'
import json
import sys
try:
    skills = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception as error:
    print("skills unreadable: %s" % error)
    raise SystemExit(0)
try:
    mcp = json.load(open(sys.argv[2], encoding="utf-8"))
except Exception as error:
    print("mcp unreadable: %s" % error)
    raise SystemExit(0)
entry = next((item for item in skills if item.get("name") == "csr"), None)
if not entry or entry.get("location") != sys.argv[3]:
    print("csr skill not discovered at %s" % sys.argv[3])
    raise SystemExit(0)
status = (mcp.get("opendossier") or {}).get("status")
if status != "connected":
    print("opendossier MCP status=%r" % (status,))
    raise SystemExit(0)
print("ok")
PY
)
if [ "$skill_row" = "ok" ]; then
  pass "study workspace natively discovers csr skill from the absolute external path and OpenDossier MCP connects"
else
  fail "study workspace natively discovers csr skill from the absolute external path and OpenDossier MCP connects ($skill_row)"
fi

# Row 4: exact tool rights across chat, plan, director, all read-only
# specialists, and build using live /agent rules and pinned evaluator.
curl -s --max-time 5 --noproxy '*' "$API/agent" > "$TMP/agents.json" || true
permission_file="$TMP/permissions.json"
if (
  cd "$REPO/packages/opencode" &&
    env -u PLAYWRIGHT_BROWSERS_PATH OPENBIO_AGENT_FILE="$TMP/agents.json" bun -e '
import { readFileSync } from "node:fs"
import { evaluate, visibleTools } from "./src/permission/index.ts"

const agents = JSON.parse(readFileSync(process.env.OPENBIO_AGENT_FILE ?? "", "utf8"))
const find = (name) => agents.find((entry) => entry?.name === name)
const rules = (name) => {
  const item = find(name)
  return Array.isArray(item?.permission) ? item.permission : []
}
const action = (rule, tool) => evaluate(tool, "*", rule).action
const allowed = (rule, tool) =>
  action(rule, tool) === "allow" && tool in visibleTools({ [tool]: true }, rule)
const denied = (rule, tool) =>
  action(rule, tool) === "deny" && !(tool in visibleTools({ [tool]: true }, rule))

const failures = []
const readOnly = [
  "plan", "director", "sophie-reg", "jenny-md", "bob-biostats",
  "marcus-cmc", "hannah-clinpharm", "anders-nonclinical", "claire-writer",
  "nadia-qa", "victor-redteam", "ectd-publisher",
]
for (const name of readOnly) {
  const rule = rules(name)
  if (!find(name)) failures.push(name + ": missing agent")
  for (const tool of ["opendossier_inspect_study", "opendossier_check_csr", "skill"]) {
    if (!allowed(rule, tool)) failures.push(name + ": expected allow " + tool)
  }
  for (const tool of ["opendossier_build_csr", "opendossier_compile", "edit", "bash"]) {
    if (!denied(rule, tool)) failures.push(name + ": expected deny " + tool)
  }
}
const buildRule = rules("build")
for (const tool of ["opendossier_inspect_study", "opendossier_check_csr", "opendossier_build_csr", "skill"]) {
  if (!allowed(buildRule, tool)) failures.push("build: expected allow " + tool)
}
for (const tool of ["opendossier_compile"]) {
  if (!denied(buildRule, tool)) failures.push("build: expected deny " + tool)
}
if (action(buildRule, "edit") !== "allow" || action(buildRule, "bash") !== "allow") {
  failures.push("build: expected edit/bash allow")
}
const chatRule = rules("chat")
if (evaluate("*", "*", chatRule).action !== "deny") failures.push("chat: expected deny *")
for (const tool of [
  "opendossier_inspect_study", "opendossier_check_csr",
  "opendossier_build_csr", "opendossier_compile", "skill", "read",
]) {
  if (!denied(chatRule, tool)) failures.push("chat: expected deny " + tool)
}
console.log(JSON.stringify({ ok: failures.length === 0, failures }))
' > "$permission_file" 2>"$TMP/permissions.err"
); then
  row4=$(
    python3 - "$permission_file" <<'PY'
import json
import sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception as error:
    print("unreadable evaluator result: %s" % error)
    raise SystemExit(0)
if data.get("ok") is True:
    print("ok")
else:
    print("; ".join(str(item) for item in (data.get("failures") or [])[:5]) or "unknown failure")
PY
  )
  if [ "$row4" = "ok" ]; then
    pass "exact MCP rights: read-only agents and plan get inspect/check only, build adds build_csr, chat denies all, compile denied everywhere"
  else
    fail "exact MCP rights: read-only agents and plan get inspect/check only, build adds build_csr, chat denies all, compile denied everywhere ($row4)"
  fi
else
  fail "exact MCP rights evaluator ran ($(tail -n 3 "$TMP/permissions.err" 2>/dev/null | tr '\n' ' '))"
fi

# Row 5: CSR trigger is present on non-chat prompts (including build) but not Chat, and start.sh supports workspace override.
trigger_row=$(python3 - "$CONFIG" "$REPO/openbio/start.sh" <<'PY'
import json
import sys
try:
    config = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception as error:
    print("config unreadable: %s" % error)
    raise SystemExit(0)
agents = config.get("agent") or {}
bad = []
for name, agent in agents.items():
    prompt = agent.get("prompt") or ""
    if name == "chat":
        if "csr skill" in prompt.lower() or "clinical study report (csr)" in prompt.lower():
            bad.append("chat prompt contains CSR trigger")
        continue
    if "clinical study report (csr)" not in prompt.lower() or "csr skill" not in prompt.lower():
        bad.append(name + ": missing CSR trigger")
start = open(sys.argv[2], encoding="utf-8").read()
if "OPENDOSSIER_WORKSPACE_ROOT" not in start or "OPENCODE_CONFIG_CONTENT" not in start:
    bad.append("start.sh missing workspace override")
print("ok" if not bad else "; ".join(bad[:5]))
PY
)
if [ "$trigger_row" = "ok" ]; then
  pass "CSR trigger appears on every non-chat agent prompt and never in Chat; start.sh carries OPENDOSSIER_WORKSPACE_ROOT override"
else
  fail "CSR trigger appears on every non-chat agent prompt and never in Chat; start.sh carries OPENDOSSIER_WORKSPACE_ROOT override ($trigger_row)"
fi

# Row 6: full-length handoff covers CSR plans and unit tests pass.
if (cd "$REPO/packages/app" && bun test src/openbio/handoff.test.ts) >"$TMP/handoff.log" 2>&1; then
  pass "handoff tests pass with full-length Send to Agent cap (200,000 chars)"
else
  fail "handoff tests pass with full-length Send to Agent cap (200,000 chars)"
  tail -n 30 "$TMP/handoff.log"
fi

exit "$FAIL"
