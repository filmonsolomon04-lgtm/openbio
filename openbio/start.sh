#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

export XDG_DATA_HOME="$HOME/.local/share/openbio-store/data"
export XDG_STATE_HOME="$HOME/.local/share/openbio-store/state"
export XDG_CACHE_HOME="$HOME/.local/share/openbio-store/cache"
mkdir -p "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"

REPO="$HOME/Projects/openbio"
WS="$HOME/Projects/openbio-workspace"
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

for pidfile in "$WS/server.pid" "$WS/ui.pid"; do
  if [ -f "$pidfile" ]; then
    kill "$(cat "$pidfile")" 2>/dev/null || true
    rm -f "$pidfile"
  fi
done
sleep 1

cd "$WS"
OPENCODE_CONFIG="$REPO/openbio/opencode.jsonc" \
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
echo $! > "$WS/ui.pid"

for i in $(seq 1 15); do
  code=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" -u "opencode:$PW" http://127.0.0.1:4444/ || echo 000)
  [ "$code" = "200" ] && break
  sleep 1
done

echo "OpenBio is running at http://127.0.0.1:4444"
xdg-open "http://127.0.0.1:4444" >/dev/null 2>&1 &
