#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
APP="$REPO/packages/app"
WS="$HOME/Projects/openbio-workspace"
PW=$(cat "$WS/.openbio-password" 2>/dev/null || echo "")
CONFIG="$REPO/openbio/opencode.jsonc"

# Row 1: the opendossier MCP entry exists and is explicitly enabled (M5 Part B).
config_row=$(python3 - "$CONFIG" <<'PY'
import json
import sys

path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as handle:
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
if entry.get("type") == "local" and not isinstance(entry.get("command"), list):
    print("missing command")
    raise SystemExit(0)
if entry.get("type") == "remote" and not isinstance(entry.get("url"), str):
    print("missing url")
    raise SystemExit(0)
if entry.get("type") != "local" or not isinstance(entry.get("command"), list) or entry.get("command") != ["/home/filmon/Projects/opendossier/bin/opendossier-mcp"]:
    print("command=%r" % entry.get("command"))
    raise SystemExit(0)
if entry.get("timeout") != 600000:
    print("timeout=%r" % entry.get("timeout"))
    raise SystemExit(0)
print("ok:%s:enabled" % entry["type"])
PY
)
if [ "$config_row" = "ok:local:enabled" ]; then
  pass "opendossier MCP entry exists and is enabled ($config_row)"
else
  fail "opendossier MCP entry exists and is enabled ($config_row)"
fi

API=""
for candidate in "http://127.0.0.1:4096" "http://127.0.0.1:4444"; do
  if [ -z "$PW" ]; then break; fi
  code=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" \
    -u "opencode:$PW" "$candidate/global/health" || echo 000)
  if [ "$code" = "200" ]; then
    API="$candidate"
    break
  fi
done

# Row 2: chat denies MCP tools while build is allowed, using the real server's
# reported agent rules and the pinned permission implementation.
if [ -z "$API" ]; then
  fail "chat agent cannot see or call MCP tools while build is allowed (no authenticated server)"
else
  agents=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" "$API/agent" || echo "")
  permission_row=$(
    cd "$REPO/packages/opencode" &&
      OPENBIO_AGENT_JSON="$agents" bun -e '
import { evaluate, visibleTools } from "./src/permission/index.ts"
const agents = JSON.parse(process.env.OPENBIO_AGENT_JSON ?? "[]")
const tool = "opendossier_inspect_study"
const find = (name) => agents.find((item) => item.name === name)
const rules = (item) => (Array.isArray(item?.permission) ? item.permission : [])
const chat = rules(find("chat"))
const build = rules(find("build"))
const visible = (rule) => tool in visibleTools({ [tool]: true }, rule)
const result = {
  chatVisible: visible(chat),
  buildVisible: visible(build),
  chatAction: evaluate(tool, "*", chat).action,
  buildAction: evaluate(tool, "*", build).action,
}
console.log(JSON.stringify(result))
' 2>/dev/null
  )
  if [ "$permission_row" = '{"chatVisible":false,"buildVisible":true,"chatAction":"deny","buildAction":"allow"}' ]; then
    pass "chat agent cannot see or call MCP tools while build is allowed ($permission_row)"
  else
    fail "chat agent cannot see or call MCP tools while build is allowed (${permission_row:-no result})"
  fi
fi

# Row 3: Defect 1 end to end through the real UI and real server, with no route mocks.
ui_health=$(curl -s --max-time 3 --noproxy '*' -o /dev/null -w "%{http_code}" \
  -u "opencode:$PW" "http://127.0.0.1:4444/" || echo 000)
if [ -z "$PW" ]; then
  fail "Defect 1 real UI flow (missing $WS/.openbio-password)"
elif [ "$ui_health" != "200" ]; then
  fail "Defect 1 real UI flow (OpenBio UI returned HTTP $ui_health)"
else
  real_log=$(mktemp)
  if (cd "$APP" && \
    env -u PLAYWRIGHT_BROWSERS_PATH XDG_CACHE_HOME="$HOME/.cache" \
      OPENBIO_PW="$PW" \
      OPENBIO_UI="http://127.0.0.1:4444" \
      OPENBIO_API="http://127.0.0.1:4096" \
      OPENBIO_DIR="$REPO" \
      bun e2e/openbio/real/m5-defect1.ts) >"$real_log" 2>&1; then
    pass "Defect 1 real UI flow (new chat differs from old and has no prior marker)"
    tail -n 1 "$real_log"
  else
    fail "Defect 1 real UI flow (new chat differs from old and has no prior marker)"
    tail -n 40 "$real_log"
  fi
  rm -f "$real_log"
fi

# Row 4: Defect 2 under the server's isolated cache with no explicit browser path.
defect2_log=$(mktemp)
if env -u PLAYWRIGHT_BROWSERS_PATH XDG_CACHE_HOME="$HOME/.local/share/openbio-store/cache" \
  "$CHECK_DIR/check_m2.sh" >"$defect2_log" 2>&1; then
  pass "Defect 2 under isolated XDG_CACHE_HOME (check_m2 Playwright row)"
else
  fail "Defect 2 under isolated XDG_CACHE_HOME (check_m2 Playwright row)"
  tail -n 60 "$defect2_log"
fi
rm -f "$defect2_log"

exit "$FAIL"
