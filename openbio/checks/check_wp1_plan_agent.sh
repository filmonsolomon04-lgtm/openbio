#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
CONFIG="$REPO/openbio/opencode.jsonc"

export PATH="$HOME/.opencode/bin:$PATH"
oc_ver=$(opencode --version 2>/dev/null || echo "missing")
if [ "$oc_ver" != "1.19.6" ]; then
  fail "opencode CLI pinned to 1.19.6 (got $oc_ver)"
  exit "$FAIL"
fi

TMP="$(mktemp -d /tmp/opencode/wp1-check.XXXXXX)"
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

mkdir -p "$TMP/data" "$TMP/state" "$TMP/cache" "$TMP/home" "$TMP/work"
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')

(
  cd "$TMP/work" &&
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
for _ in $(seq 1 60); do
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
  fail "isolated pinned server starts with OPENCODE_CONFIG=openbio/opencode.jsonc"
  tail -n 20 "$TMP/server.log" 2>/dev/null
  exit "$FAIL"
fi
pass "isolated pinned server starts with OPENCODE_CONFIG=openbio/opencode.jsonc (port $PORT)"

agents=$(curl -s --max-time 5 --noproxy '*' "$API/agent" || echo "")
if [ -z "$agents" ]; then
  fail "GET /agent returned agent list"
  exit "$FAIL"
fi

# Row 1: plan agent is registered as a primary agent from the config.
row1=$(
  cd "$REPO/packages/opencode" &&
    env -u PLAYWRIGHT_BROWSERS_PATH OPENBIO_AGENT_JSON="$agents" bun -e '
const agents = JSON.parse(process.env.OPENBIO_AGENT_JSON ?? "[]")
const plan = agents.find((item) => item.name === "plan")
const expected = "Read-only strategy, planning, and draft review (reads workspace files, never edits or runs commands)"
console.log(JSON.stringify({
  present: Boolean(plan),
  mode: plan?.mode ?? null,
  descriptionMatches: plan?.description === expected,
}))
' 2>/dev/null
)
if [ "$row1" = '{"present":true,"mode":"primary","descriptionMatches":true}' ]; then
  pass "plan agent is registered as a primary agent in /agent ($row1)"
else
  fail "plan agent is registered as a primary agent in /agent (${row1:-no result})"
fi

# Rows 2-4: check evaluated actions and tool visibility with the pinned permission evaluator.
permission_row=$(
  cd "$REPO/packages/opencode" &&
    env -u PLAYWRIGHT_BROWSERS_PATH OPENBIO_AGENT_JSON="$agents" bun -e '
import { evaluate, visibleTools } from "./src/permission/index.ts"
const agents = JSON.parse(process.env.OPENBIO_AGENT_JSON ?? "[]")
const rules = (name) => {
  const item = agents.find((entry) => entry.name === name)
  return Array.isArray(item?.permission) ? item.permission : []
}
const plan = rules("plan")
const chat = rules("chat")
const isAllowed = (tool, rule) =>
  evaluate(tool, "*", rule).action === "allow" && tool in visibleTools({ [tool]: true }, rule)
const isDenied = (tool, rule) =>
  evaluate(tool, "*", rule).action === "deny" && !(tool in visibleTools({ [tool]: true }, rule))
const planReadTools = ["read", "glob", "grep", "list", "webfetch", "websearch"]
const planDeniedTools = ["edit", "write", "patch", "bash", "todowrite", "opendossier_compile"]
const chatDeniedTools = ["webfetch", "websearch", "read", "edit", "bash", "opendossier_compile"]
console.log(JSON.stringify({
  planAllowed: Object.fromEntries(planReadTools.map((tool) => [tool, isAllowed(tool, plan)])),
  planDenied: Object.fromEntries(planDeniedTools.map((tool) => [tool, isDenied(tool, plan)])),
  chatDenied: Object.fromEntries(chatDeniedTools.map((tool) => [tool, isDenied(tool, chat)])),
}))
' 2>/dev/null
)

row2=$(printf '%s' "$permission_row" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    tools = ["read", "glob", "grep", "list", "webfetch", "websearch"]
    print("PASS" if all(data.get("planAllowed", {}).get(t) is True for t in tools) else "FAIL")
except Exception:
    print("FAIL")
')
if [ "$row2" = "PASS" ]; then
  pass "plan agent is allowed read, glob, grep, list, webfetch, and websearch"
else
  fail "plan agent is allowed read, glob, grep, list, webfetch, and websearch (${permission_row:-no result})"
fi

row3=$(printf '%s' "$permission_row" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    tools = ["edit", "write", "patch", "bash", "todowrite", "opendossier_compile"]
    print("PASS" if all(data.get("planDenied", {}).get(t) is True for t in tools) else "FAIL")
except Exception:
    print("FAIL")
')
if [ "$row3" = "PASS" ]; then
  pass "plan agent is denied edit, write, patch, bash, todowrite, and opendossier_compile (hidden and denied)"
else
  fail "plan agent is denied edit, write, patch, bash, todowrite, and opendossier_compile (${permission_row:-no result})"
fi

row4=$(printf '%s' "$permission_row" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    tools = ["webfetch", "websearch", "read", "edit", "bash", "opendossier_compile"]
    print("PASS" if all(data.get("chatDenied", {}).get(t) is True for t in tools) else "FAIL")
except Exception:
    print("FAIL")
')
if [ "$row4" = "PASS" ]; then
  pass "chat agent is still denied webfetch, websearch, read, edit, bash, and opendossier_compile"
else
  fail "chat agent is still denied webfetch, websearch, read, edit, bash, and opendossier_compile (${permission_row:-no result})"
fi

exit "$FAIL"
