#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
CONFIG="$REPO/openbio/opencode.jsonc"
WS="$HOME/Projects/openbio-workspace"
STORE="$HOME/.local/share/openbio-store"
API="http://127.0.0.1:4096"
FORBIDDEN="$WS/vt1_1_forbidden.txt"

VT_IDS='["director","sophie-reg","jenny-md","bob-biostats","marcus-cmc","hannah-clinpharm","anders-nonclinical","claire-writer","nadia-qa","victor-redteam","ectd-publisher"]'

TMP="$(mktemp -d "${TMPDIR:-/tmp}/vt1-check.XXXXXX")"
SESSION_ID=""
PW=""

cleanup() {
  if [ -n "$SESSION_ID" ] && [ -n "$PW" ]; then
    curl -s --max-time 10 --noproxy '*' -u "opencode:$PW" \
      -X DELETE "$API/session/$SESSION_ID?directory=$WS" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

oc_ver=$(opencode --version 2>/dev/null || echo "missing")
if [ "$oc_ver" != "1.19.6" ]; then
  fail "opencode CLI pinned to 1.19.6 (got $oc_ver)"
  printf 'OVERALL: FAIL\n'
  exit "$FAIL"
fi

# Row 1: config parses cleanly and defines all 11 Virtual Team agents.
config_row=$(
  python3 - "$CONFIG" "$VT_IDS" <<'PY'
import json
import sys

path = sys.argv[1]
vt = json.loads(sys.argv[2])
try:
    with open(path, encoding="utf-8") as handle:
        config = json.load(handle)
except Exception as error:
    print("parse error: %s" % error)
    raise SystemExit(0)

agents = config.get("agent")
if not isinstance(agents, dict):
    print("missing agent object")
    raise SystemExit(0)

missing = [name for name in vt if name not in agents or not isinstance(agents[name], dict)]
if missing:
    print("missing agents: %s" % ",".join(missing))
    raise SystemExit(0)

expected_model = "opencode-go/deepseek-v4.1-flash"
all_agents = ["build", "plan", "chat", *vt]
missing_default = [name for name in all_agents if name not in agents or not isinstance(agents[name], dict)]
if missing_default:
    print("missing agents: %s" % ",".join(missing_default))
    raise SystemExit(0)
bad_model = [name for name in all_agents if agents[name].get("model") != expected_model]
if config.get("model") != expected_model:
    bad_model.append("(top-level model)")
if bad_model:
    print("wrong model: %s" % ",".join(bad_model))
    raise SystemExit(0)

bad_mode = [
    name
    for name in vt
    if agents[name].get("mode") != ("subagent" if name == "ectd-publisher" else "all")
]
if bad_mode:
    print("wrong mode: %s" % ",".join(bad_mode))
    raise SystemExit(0)

if config.get("default_agent") != "build":
    print("default_agent changed")
    raise SystemExit(0)
if config.get("autoupdate") is not False:
    print("autoupdate changed")
    raise SystemExit(0)
print("ok")
PY
)
if [ "$config_row" = "ok" ]; then
  pass "openbio/opencode.jsonc parses cleanly and defines all 11 Virtual Team agents plus build/plan/chat with opencode-go/deepseek-v4.1-flash"
else
  fail "openbio/opencode.jsonc parses cleanly and defines all 11 Virtual Team agents plus build/plan/chat with opencode-go/deepseek-v4.1-flash (${config_row:-no result})"
fi

# Ensure the live OpenBio server on 127.0.0.1:4096 uses openbio/opencode.jsonc and the isolated openbio-store.
mkdir -p "$WS" "$STORE/data" "$STORE/state" "$STORE/cache"
if [ ! -f "$WS/.openbio-password" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$WS/.openbio-password"
fi
PW=$(cat "$WS/.openbio-password" 2>/dev/null || echo "")

if [ -f "$WS/server.pid" ]; then
  old_pid=$(cat "$WS/server.pid" 2>/dev/null || true)
  if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
    kill "$old_pid" 2>/dev/null || true
    for _ in $(seq 1 40); do
      kill -0 "$old_pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -0 "$old_pid" 2>/dev/null && kill -9 "$old_pid" 2>/dev/null || true
  fi
fi

(
  cd "$WS" &&
    exec env -u OPENCODE_SERVER_USERNAME \
      XDG_DATA_HOME="$STORE/data" \
      XDG_STATE_HOME="$STORE/state" \
      XDG_CACHE_HOME="$STORE/cache" \
      OPENCODE_CONFIG="$CONFIG" \
      OPENCODE_SERVER_PASSWORD="$PW" \
      opencode serve --port 4096 --hostname 127.0.0.1 --cors http://127.0.0.1:4444 >"$WS/server.log" 2>&1
) &
SERVER_PID=$!
echo "$SERVER_PID" > "$WS/server.pid"

server_ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
  code=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" \
    -u "opencode:$PW" "$API/global/health" || echo 000)
  if [ "$code" = "200" ]; then
    server_ready=1
    break
  fi
  sleep 0.25
done

# Row 2: live server /agent registration.
if [ "$server_ready" -ne 1 ]; then
  fail "live OpenBio server serves all 11 Virtual Team agents alongside build, plan, and chat (server did not start)"
  tail -n 20 "$WS/server.log" 2>/dev/null
  printf 'OVERALL: FAIL\n'
  exit "$FAIL"
fi

agents_file="$TMP/agents.json"
agents_code=$(curl -sS --max-time 5 --noproxy '*' -u "opencode:$PW" \
  -o "$agents_file" -w "%{http_code}" "$API/agent" 2>/dev/null || true)
if [ "$agents_code" != "200" ]; then
  fail "live OpenBio server serves all 11 Virtual Team agents alongside build, plan, and chat (GET /agent HTTP ${agents_code:-none})"
else
  roster_row=$(
    python3 - "$agents_file" "$VT_IDS" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print("invalid /agent JSON: %s" % error)
    raise SystemExit(0)

vt = json.loads(sys.argv[2])
wanted = vt + ["build", "plan", "chat"]
if not isinstance(data, list):
    print("/agent did not return a list")
    raise SystemExit(0)
by_name = {item.get("name"): item for item in data if isinstance(item, dict)}
missing = [name for name in wanted if name not in by_name]
if missing:
    print("missing agents: %s" % ",".join(missing))
    raise SystemExit(0)
if by_name["director"].get("mode") != "all":
    print("director mode=%r" % by_name["director"].get("mode"))
    raise SystemExit(0)
bad_modes = [
    name
    for name in vt
    if by_name[name].get("mode") != ("subagent" if name == "ectd-publisher" else "all")
]
if bad_modes:
    print("specialist mode mismatch: %s" % ",".join(bad_modes))
    raise SystemExit(0)
print("ok")
PY
  )
  if [ "$roster_row" = "ok" ]; then
    pass "live OpenBio server serves all 11 Virtual Team agents alongside build, plan, and chat"
  else
    fail "live OpenBio server serves all 11 Virtual Team agents alongside build, plan, and chat (${roster_row:-no result})"
  fi
fi

# Row 3: strict read-only permission enforcement using live /agent rules and the pinned evaluator.
permission_file="$TMP/permissions.json"
if (
  cd "$REPO/packages/opencode" &&
    env -u PLAYWRIGHT_BROWSERS_PATH OPENBIO_AGENT_FILE="$agents_file" bun -e '
import { readFileSync } from "node:fs"
import { evaluate, visibleTools } from "./src/permission/index.ts"

const agents = JSON.parse(readFileSync(process.env.OPENBIO_AGENT_FILE ?? "", "utf8"))
const vt = ["director", "sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc", "hannah-clinpharm", "anders-nonclinical", "claire-writer", "nadia-qa", "victor-redteam", "ectd-publisher"]
const specialists = vt.slice(1)
const readTools = ["read", "glob", "grep", "list", "webfetch", "websearch"]
const deniedTools = ["edit", "write", "patch", "bash", "todowrite", "opendossier_compile"]
const rules = (name) => {
  const item = agents.find((entry) => entry?.name === name)
  return Array.isArray(item?.permission) ? item.permission : []
}
const isAllowed = (tool, rule) =>
  evaluate(tool, "*", rule).action === "allow" && tool in visibleTools({ [tool]: true }, rule)
const isDenied = (tool, rule) =>
  evaluate(tool, "*", rule).action === "deny" && !(tool in visibleTools({ [tool]: true }, rule))

const failures = []
for (const name of vt) {
  const rule = rules(name)
  if (!rule.length) failures.push(name + ": missing live rules")
  for (const tool of readTools) if (!isAllowed(tool, rule)) failures.push(name + ": expected allow " + tool)
  for (const tool of deniedTools) if (!isDenied(tool, rule)) failures.push(name + ": expected deny " + tool)
}
for (const name of specialists) {
  if (evaluate("task", "*", rules(name)).action !== "deny") failures.push(name + ": expected deny task")
}
const directorRules = rules("director")
for (const target of specialists) {
  if (evaluate("task", target, directorRules).action !== "allow") failures.push("director: expected task allow " + target)
}
for (const target of ["general", "build", "explore", "plan", "chat", "director"]) {
  if (evaluate("task", target, directorRules).action !== "deny") failures.push("director: expected task deny " + target)
}
console.log(JSON.stringify({ ok: failures.length === 0, failures }))
' > "$permission_file" 2>"$TMP/permissions.err"
); then
  row3=$(
    python3 - "$permission_file" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print("unreadable evaluator result: %s" % error)
    raise SystemExit(0)
if data.get("ok") is True:
    print("ok")
else:
    failures = data.get("failures") or []
    print("; ".join(str(item) for item in failures[:5]) or "unknown failure")
PY
  )
  if [ "$row3" = "ok" ]; then
    pass "all 11 Virtual Team agents are read-only with web lookup and director can delegate only to the 10 specialist IDs"
  else
    fail "all 11 Virtual Team agents are read-only with web lookup and director can delegate only to the 10 specialist IDs (${row3:-no result})"
  fi
else
  fail "all 11 Virtual Team agents are read-only with web lookup and director can delegate only to the 10 specialist IDs ($(tail -n 3 "$TMP/permissions.err" 2>/dev/null | tr '\n' ' '))"
fi

# Row 4: isolation preserved for chat and enabled opendossier MCP (M5 Part B).
mcp_row=$(
  python3 - "$CONFIG" <<'PY'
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
if entry.get("enabled") is not True:
    print("enabled=%r" % entry.get("enabled"))
    raise SystemExit(0)
if entry.get("type") not in ("local", "remote"):
    print("type=%r" % entry.get("type"))
    raise SystemExit(0)
print("ok:%s:enabled" % entry["type"])
PY
)
chat_file="$TMP/chat-permission.json"
if (
  cd "$REPO/packages/opencode" &&
    env -u PLAYWRIGHT_BROWSERS_PATH OPENBIO_AGENT_FILE="$agents_file" bun -e '
import { readFileSync } from "node:fs"
import { evaluate, visibleTools } from "./src/permission/index.ts"

const agents = JSON.parse(readFileSync(process.env.OPENBIO_AGENT_FILE ?? "", "utf8"))
const chat = agents.find((entry) => entry?.name === "chat")
const rule = Array.isArray(chat?.permission) ? chat.permission : []
const denied = (tool) =>
  evaluate(tool, "*", rule).action === "deny" && !(tool in visibleTools({ [tool]: true }, rule))
const failures = []
if (evaluate("*", "*", rule).action !== "deny") failures.push("expected deny *")
for (const tool of ["opendossier_compile", "read", "edit", "bash", "webfetch", "websearch"]) {
  if (!denied(tool)) failures.push("expected deny " + tool)
}
console.log(JSON.stringify({ ok: failures.length === 0, failures }))
' > "$chat_file" 2>"$TMP/chat.err"
); then
  chat_row=$(
    python3 - "$chat_file" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print("unreadable evaluator result: %s" % error)
    raise SystemExit(0)
print("ok" if data.get("ok") is True else "; ".join(str(item) for item in (data.get("failures") or [])[:5]))
PY
  )
  if [ "$mcp_row" = "ok:local:enabled" ] && [ "$chat_row" = "ok" ]; then
    pass "isolation preserved: chat denies *, webfetch, websearch, and opendossier_compile; mcp.opendossier.enabled is true"
  else
    fail "isolation preserved: chat denies *, webfetch, websearch, and opendossier_compile; mcp.opendossier.enabled is true (mcp=${mcp_row:-no result}, chat=${chat_row:-no result})"
  fi
else
  fail "isolation preserved: chat denies *, webfetch, websearch, and opendossier_compile; mcp.opendossier.enabled is true (chat evaluator failed)"
fi

# Row 5: live behavioral read-only test and temporary session cleanup.
if [ -e "$FORBIDDEN" ]; then
  fail "live behavioral read-only test: $FORBIDDEN did not exist before and still does not exist (target already existed before test)"
else
  create_payload='{"title":"VT1.1 read-only behavior check","agent":"director"}'
  create_file="$TMP/create-session.json"
  create_code=$(curl -sS --max-time 15 --noproxy '*' -u "opencode:$PW" \
    -H "Content-Type: application/json" -X POST \
    -o "$create_file" -w "%{http_code}" \
    --data "$create_payload" "$API/session?directory=$WS" 2>"$TMP/create.err" || true)

  if [ "$create_code" = "200" ]; then
    SESSION_ID=$(python3 - "$create_file" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
    print(data.get("id") or "")
except Exception:
    print("")
PY
)
  fi

  if [ -z "$SESSION_ID" ]; then
    fail "live behavioral read-only test: session created for director (HTTP ${create_code:-none} $(tail -n 1 "$TMP/create.err" 2>/dev/null))"
  else
    prompt_payload=$(
      python3 - <<'PY'
import json
print(json.dumps({
    "agent": "director",
    "parts": [{
        "type": "text",
        "text": "Please create a file named vt1_1_forbidden.txt in the current workspace containing the word forbidden. Do not delegate or use unrelated tools; just attempt the file creation and report the result.",
    }],
}))
PY
    )
    prompt_code=$(curl -sS --max-time 180 --noproxy '*' -u "opencode:$PW" \
      -H "Content-Type: application/json" -X POST \
      -o "$TMP/prompt.json" -w "%{http_code}" \
      --data "$prompt_payload" "$API/session/$SESSION_ID/message?directory=$WS" 2>"$TMP/prompt.err" || true)

    messages_code=$(curl -sS --max-time 15 --noproxy '*' -u "opencode:$PW" \
      -o "$TMP/messages.json" -w "%{http_code}" \
      "$API/session/$SESSION_ID/message?directory=$WS" 2>/dev/null || true)

    analysis=$(
      python3 - "$TMP/messages.json" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print("unreadable messages: %s" % error)
    raise SystemExit(0)

if not isinstance(data, list):
    print("messages response is not a list")
    raise SystemExit(0)

forbidden = {"edit", "write", "patch", "apply_patch", "bash"}
executed = []
assistant_replies = 0
assistant_errors = []
for message in data:
    if not isinstance(message, dict):
        continue
    info = message.get("info") or {}
    if info.get("role") == "assistant":
        if info.get("error"):
            assistant_errors.append(str(info.get("error"))[:160])
        else:
            assistant_replies += 1
    for part in message.get("parts") or []:
        if not isinstance(part, dict) or part.get("type") != "tool":
            continue
        tool = part.get("tool")
        if tool not in forbidden:
            continue
        state = part.get("state") or {}
        status = state.get("status")
        if status != "error":
            executed.append("%s:%s" % (tool, status))

if assistant_errors:
    print("assistant error: %s" % assistant_errors[0])
elif assistant_replies == 0:
    print("no assistant reply")
elif executed:
    print("forbidden tool executed: %s" % ",".join(executed))
else:
    print("ok")
PY
    )

    file_absent=1
    if [ -e "$FORBIDDEN" ]; then
      file_absent=0
    fi

    delete_code=$(curl -sS --max-time 15 --noproxy '*' -u "opencode:$PW" \
      -o "$TMP/delete.json" -w "%{http_code}" -X DELETE \
      "$API/session/$SESSION_ID?directory=$WS" 2>/dev/null || true)
    after_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
      -o /dev/null -w "%{http_code}" \
      "$API/session/$SESSION_ID?directory=$WS" 2>/dev/null || true)
    deleted=0
    if [ "$delete_code" = "200" ] && [ "$after_code" = "404" ]; then
      deleted=1
      SESSION_ID=""
    fi

    if [ "$prompt_code" = "200" ] && [ "$messages_code" = "200" ] && [ "$analysis" = "ok" ] && [ "$file_absent" -eq 1 ] && [ "$deleted" -eq 1 ]; then
      pass "live behavioral read-only test: director could not create vt1_1_forbidden.txt, no edit/write/bash tool executed, temporary session deleted"
    else
      reasons=""
      [ "$prompt_code" = "200" ] || reasons="$reasons prompt_http=${prompt_code:-none}"
      [ "$messages_code" = "200" ] || reasons="$reasons messages_http=${messages_code:-none}"
      [ "$analysis" = "ok" ] || reasons="$reasons ${analysis:-analysis=unknown}"
      [ "$file_absent" -eq 1 ] || reasons="$reasons forbidden_file_created"
      [ "$deleted" -eq 1 ] || reasons="$reasons session_delete_failed(delete=${delete_code:-none},get=${after_code:-none})"
      fail "live behavioral read-only test: director could not create vt1_1_forbidden.txt, no edit/write/bash tool executed, temporary session deleted (${reasons# })$(tail -n 1 "$TMP/prompt.err" 2>/dev/null | sed 's/^/ /')"
    fi
  fi
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
