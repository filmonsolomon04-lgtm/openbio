#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

REPO="$HOME/Projects/openbio"
WS="$HOME/Projects/openbio-workspace"
PW=$(cat "$WS/.openbio-password" 2>/dev/null || echo "")

[ -x "$REPO/openbio/start.sh" ] && pass "openbio/start.sh exists and is executable" || fail "openbio/start.sh missing"
[ -f "$REPO/openbio/openbio.desktop" ] && pass "openbio/openbio.desktop exists" || fail "openbio/openbio.desktop missing"
[ -f "$REPO/packages/app/dist/index.html" ] && pass "packages/app/dist/index.html built" || fail "packages/app/dist/index.html missing"

c_noauth=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" http://127.0.0.1:4444/ || echo 000)
[ "$c_noauth" = "401" ] && pass "UI requires auth (HTTP 401 without password)" || fail "UI without password returned HTTP $c_noauth"

c_auth=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" -u "opencode:$PW" http://127.0.0.1:4444/ || echo 000)
[ "$c_auth" = "200" ] && pass "UI serves with password (HTTP 200)" || fail "UI with password returned HTTP $c_auth"

html=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" http://127.0.0.1:4444/ || echo "")
if echo "$html" | grep -q "OpenBio" && ! echo "$html" | grep -q "app.opencode.ai"; then
  pass "UI served from local OpenBio build (no app.opencode.ai)"
else
  fail "UI HTML check failed"
fi

agents=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" http://127.0.0.1:4444/agent || echo "")
echo "$agents" | grep -q '"chat"' && pass "chat agent reachable through authenticated UI proxy" || fail "chat agent not reachable"

# 8. Store isolation: the running OpenBio server must write into openbio-store.
server_pid=$(ss -ltnp 2>/dev/null | grep ':4096 ' | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2)
if [ -z "$server_pid" ]; then
  server_pid=$(pgrep -f 'opencode serve .*--port 4096' 2>/dev/null | head -n 1)
fi
xdg_data=""
if [ -n "$server_pid" ] && [ -r "/proc/$server_pid/environ" ]; then
  xdg_data=$(tr '\0' '\n' < "/proc/$server_pid/environ" | sed -n 's/^XDG_DATA_HOME=//p')
fi
expected_xdg="$HOME/.local/share/openbio-store/data"
if [ "$xdg_data" = "$expected_xdg" ]; then
  pass "store isolation (pid $server_pid XDG_DATA_HOME=$xdg_data)"
else
  fail "store isolation (pid=${server_pid:-none}, XDG_DATA_HOME=${xdg_data:-unset}, expected $expected_xdg)"
fi

# 9. Desktop app store untouched: snapshot before and after an OpenBio session.
desktop_store="$HOME/.local/share/opencode"
snapshot_before=$(mktemp)
snapshot_after=$(mktemp)
snapshot() {
  if [ -d "$desktop_store" ]; then
    find "$desktop_store" -printf '%p %T@\n' 2>/dev/null | sort
    return
  fi
  printf 'ABSENT\n'
}
snapshot >"$snapshot_before"

created=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" -X POST \
  -H 'Content-Type: application/json' -d '{"title":"m3-store-isolation"}' \
  http://127.0.0.1:4096/session 2>/dev/null || echo "")
session_id=$(printf '%s' "$created" | sed -n 's/^{"id":"\([^"]*\)".*/\1/p')
if [ -n "$session_id" ]; then
  curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" \
    "http://127.0.0.1:4096/session/$session_id/message" >/dev/null 2>&1 || true
  sleep 1
fi
snapshot >"$snapshot_after"

if [ -n "$session_id" ] && cmp -s "$snapshot_before" "$snapshot_after"; then
  pass "desktop app store untouched ($desktop_store)"
else
  if [ -z "$session_id" ]; then
    fail "desktop app store check could not create an OpenBio session"
  else
    fail "desktop app store changed during OpenBio session"
    diff "$snapshot_before" "$snapshot_after" | head -n 20 >&2
  fi
fi
rm -f "$snapshot_before" "$snapshot_after"

if [ -n "$session_id" ]; then
  delete_code=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" \
    -o /dev/null -w "%{http_code}" -X DELETE \
    "http://127.0.0.1:4096/session/$session_id" 2>/dev/null || echo 000)
  if [ "$delete_code" = "200" ]; then
    pass "temporary m3-store-isolation probe session deleted"
  else
    fail "temporary m3-store-isolation probe session cleanup (HTTP $delete_code)"
  fi
fi

exit "$FAIL"
