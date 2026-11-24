#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

export PATH="$HOME/.bun/bin:$PATH"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"

APP="$HOME/Projects/openbio/packages/app"
PORT="${PLAYWRIGHT_PORT:-3000}"

typecheck_log=$(mktemp)
if (cd "$APP" && bun run typecheck) >"$typecheck_log" 2>&1; then
  pass "packages/app typecheck (project picker)"
else
  fail "packages/app typecheck (project picker)"
  tail -40 "$typecheck_log"
fi

e2e_log=$(mktemp)
if (cd "$APP" && PLAYWRIGHT_PORT="$PORT" PLAYWRIGHT_WORKERS=1 \
  bun run test:e2e e2e/openbio/project-picker.spec.ts) >"$e2e_log" 2>&1; then
  pass "Playwright project picker and home contrast (port $PORT)"
else
  fail "Playwright project picker and home contrast (port $PORT)"
  tail -80 "$e2e_log"
fi

rm -f "$typecheck_log" "$e2e_log"
exit "$FAIL"
