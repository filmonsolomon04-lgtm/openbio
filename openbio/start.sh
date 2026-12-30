#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

export XDG_DATA_HOME="$HOME/.local/share/openbio-store/data"
export XDG_STATE_HOME="$HOME/.local/share/openbio-store/state"
export XDG_CACHE_HOME="$HOME/.local/share/openbio-store/cache"
mkdir -p "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"

REPO="$HOME/Projects/openbio"
WS="$HOME/Projects/openbio-workspace"
export OPENDOSSIER_WORKSPACE_ROOT="${OPENDOSSIER_WORKSPACE_ROOT:-$WS}"
mkdir -p "$WS"

if [ ! -f "$WS/.openbio-password" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$WS/.openbio-password"
  echo "Generated password at $WS/.openbio-password"
fi
PW=$(cat "$WS/.openbio-password")

if [ ! -f "$REPO/packages/app/dist/index.html" ] || [ "${1:-}" = "--rebuild" ]; then
  echo "Building OpenBio UI..."
  (cd "$REPO/packages/app" && bun run build)
fi

stop_existing_ui() {
  if [ -f "$WS/ui.pid" ]; then
    local pid
    pid="$(cat "$WS/ui.pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
    rm -f "$WS/ui.pid"
  fi

  # Stop any stale openbio/serve.ts process even when ui.pid is missing or stale.
  for pid in $(pgrep -f "openbio/serve\.ts" 2>/dev/null || true); do
    [ "$pid" = "$$" ] && continue
    if ps -p "$pid" -o args= 2>/dev/null | grep -Eq "(bun|node).*openbio/serve\.ts"; then
      kill "$pid" 2>/dev/null || true
    fi
  done

  # Stop whatever process is still listening on the OpenBio UI port.
  if command -v lsof >/dev/null 2>&1; then
    for pid in $(lsof -ti tcp:4444 -sTCP:LISTEN 2>/dev/null || true); do
      [ "$pid" = "$$" ] && continue
      kill "$pid" 2>/dev/null || true
    done
  elif command -v fuser >/dev/null 2>&1; then
    fuser -k 4444/tcp >/dev/null 2>&1 || true
  fi

  for _ in $(seq 1 30); do
    if ! lsof -ti tcp:4444 -sTCP:LISTEN >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
  done

  if command -v lsof >/dev/null 2>&1; then
    for pid in $(lsof -ti tcp:4444 -sTCP:LISTEN 2>/dev/null || true); do
      [ "$pid" = "$$" ] && continue
      kill -9 "$pid" 2>/dev/null || true
    done
  fi
  sleep 0.2
}

for pidfile in "$WS/server.pid" "$WS/ui.pid"; do
  if [ -f "$pidfile" ]; then
    kill "$(cat "$pidfile")" 2>/dev/null || true
    rm -f "$pidfile"
  fi
done
stop_existing_ui
sleep 1

OPENDOSSIER_ENV_OVERRIDE="$(python3 - "$OPENDOSSIER_WORKSPACE_ROOT" <<'PY'
import json, sys
print(json.dumps({"mcp": {"opendossier": {
    "type": "local",
    "command": ["/home/filmon/Projects/opendossier/bin/opendossier-mcp"],
    "environment": {"OPENDOSSIER_WORKSPACE_ROOT": sys.argv[1]},
    "enabled": True,
    "timeout": 600000,
}}}))
PY
)"

cd "$WS"
OPENCODE_CONFIG="$REPO/openbio/opencode.jsonc" \
OPENCODE_CONFIG_CONTENT="$OPENDOSSIER_ENV_OVERRIDE" \
OPENCODE_SERVER_PASSWORD="$PW" \
  nohup opencode serve --port 4096 --hostname 127.0.0.1 --cors http://127.0.0.1:4444 > "$WS/server.log" 2>&1 &
echo $! > "$WS/server.pid"

for i in $(seq 1 20); do
  code=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" -u "opencode:$PW" http://127.0.0.1:4096/global/health || echo 000)
  [ "$code" = "200" ] && break
  sleep 1
done

cd "$REPO"
nohup bun run "$REPO/openbio/serve.ts" > "$WS/ui.log" 2>&1 &
UI_PID=$!
echo "$UI_PID" > "$WS/ui.pid"

ui_ready=0
for i in $(seq 1 15); do
  if ! kill -0 "$UI_PID" 2>/dev/null; then
    echo "OpenBio UI failed to start; see $WS/ui.log" >&2
    tail -n 20 "$WS/ui.log" >&2 || true
    exit 1
  fi
  code=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" -u "opencode:$PW" http://127.0.0.1:4444/ || echo 000)
  if [ "$code" = "200" ]; then
    ui_ready=1
    break
  fi
  sleep 1
done
if [ "$ui_ready" -ne 1 ]; then
  echo "OpenBio UI did not become ready on http://127.0.0.1:4444; see $WS/ui.log" >&2
  tail -n 20 "$WS/ui.log" >&2 || true
  exit 1
fi

echo "OpenBio is running at http://127.0.0.1:4444"
xdg-open "http://127.0.0.1:4444" >/dev/null 2>&1 &
