#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"

export HOME="${HOME:-/home/openbio}"
export OPENCODE_CONFIG="${OPENCODE_CONFIG:-/app/openbio/docker/opencode.docker.jsonc}"
export OPENCODE_SERVER_USERNAME="${OPENCODE_SERVER_USERNAME:-opencode}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-/data/openbio-store/data}"
export XDG_STATE_HOME="${XDG_STATE_HOME:-/data/openbio-store/state}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-/data/openbio-store/cache}"
export OPENBIO_WORKSPACE_ROOT="${OPENBIO_WORKSPACE_ROOT:-/workspace}"
export OPENDOSSIER_WORKSPACE_ROOT="${OPENDOSSIER_WORKSPACE_ROOT:-/workspace}"
export OPENBIO_BIND_HOST="${OPENBIO_BIND_HOST:-0.0.0.0}"
export OPENBIO_PUBLIC_ORIGINS="${OPENBIO_PUBLIC_ORIGINS:-}"
export OPENBIO_VOICE_CACHE_DIR="${OPENBIO_VOICE_CACHE_DIR:-/data/voice-cache}"
export OPENBIO_VOICE_MODELS_DIR="${OPENBIO_VOICE_MODELS_DIR:-/data/voice-cache/models}"
export HF_HOME="${HF_HOME:-/data/voice-cache/models/hf}"

if [ -z "${OPENCODE_SERVER_PASSWORD:-}" ]; then
  echo "ERROR: OPENCODE_SERVER_PASSWORD is required" >&2
  exit 1
fi

mkdir -p \
  "$XDG_DATA_HOME" \
  "$XDG_STATE_HOME" \
  "$XDG_CACHE_HOME" \
  "$OPENBIO_VOICE_CACHE_DIR" \
  "$OPENBIO_WORKSPACE_ROOT"

CORS_ARGS=()
if [ -n "$OPENBIO_PUBLIC_ORIGINS" ]; then
  IFS=',' read -ra ORIGINS <<< "$OPENBIO_PUBLIC_ORIGINS"
  for origin in "${ORIGINS[@]}"; do
    origin="$(printf '%s' "$origin" | tr -d '[:space:]')"
    if [ -n "$origin" ]; then
      CORS_ARGS+=(--cors "$origin")
    fi
  done
fi

OC_PID=""
UI_PID=""

cleanup() {
  trap - EXIT TERM INT
  if [ -n "$UI_PID" ] && kill -0 "$UI_PID" 2>/dev/null; then
    kill -TERM "$UI_PID" 2>/dev/null || true
  fi
  if [ -n "$OC_PID" ] && kill -0 "$OC_PID" 2>/dev/null; then
    kill -TERM "$OC_PID" 2>/dev/null || true
  fi
  if [ -n "$UI_PID" ]; then
    wait "$UI_PID" 2>/dev/null || true
  fi
  if [ -n "$OC_PID" ]; then
    wait "$OC_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT TERM INT

cd "$OPENBIO_WORKSPACE_ROOT"
opencode serve \
  --port 4096 \
  --hostname 127.0.0.1 \
  "${CORS_ARGS[@]}" \
  > /tmp/openbio-opencode.log 2>&1 &
OC_PID=$!

backend_ready=0
for _ in $(seq 1 120); do
  if ! kill -0 "$OC_PID" 2>/dev/null; then
    break
  fi
  if node - <<'NODE' >/dev/null 2>&1
const username = process.env.OPENCODE_SERVER_USERNAME || "opencode"
const password = process.env.OPENCODE_SERVER_PASSWORD || ""
const authorization = "Basic " + Buffer.from(`${username}:${password}`).toString("base64")
fetch("http://127.0.0.1:4096/global/health", {
  headers: { authorization },
  signal: AbortSignal.timeout(1000),
})
  .then((response) => process.exit(response.ok ? 0 : 1))
  .catch(() => process.exit(1))
NODE
  then
    backend_ready=1
    break
  fi
  sleep 0.5
done

if [ "$backend_ready" -ne 1 ]; then
  echo "ERROR: opencode serve did not become ready" >&2
  cat /tmp/openbio-opencode.log >&2 || true
  exit 1
fi

cd /app
bun run /app/openbio/serve.ts > /tmp/openbio-serve.log 2>&1 &
UI_PID=$!

wait -n "$OC_PID" "$UI_PID" || true
cleanup
