#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

export PATH="$HOME/.bun/bin:$PATH"

# Playwright derives its browser cache from XDG_CACHE_HOME when PLAYWRIGHT_BROWSERS_PATH
# is unset. Inside OpenBio, XDG_CACHE_HOME points at the isolated openbio-store cache,
# so pin the normal user cache to keep the installed browsers discoverable from both
# plain terminals and OpenBio agent sessions.
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -d "$HOME/.cache/ms-playwright" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"
fi

APP="$HOME/Projects/openbio/packages/app"

if ! command -v bun >/dev/null 2>&1; then
  fail "bun is available"
  
export PATH="$HOME/.opencode/bin:$PATH"
oc_ver=$(opencode --version 2>/dev/null || echo "missing")
if [ "$oc_ver" = "1.19.6" ]; then
  pass "opencode CLI still pinned to 1.19.6"
else
  fail "opencode CLI version ($oc_ver)"
fi

exit "$FAIL"
fi
pass "bun is available"

typecheck_log=$(mktemp)
if (cd "$APP" && bun run typecheck) >"$typecheck_log" 2>&1; then
  pass "packages/app typecheck"
else
  fail "packages/app typecheck"
  tail -40 "$typecheck_log"
fi

port="${PLAYWRIGHT_PORT:-3000}"

e2e_log=$(mktemp)
if (cd "$APP" && PLAYWRIGHT_PORT="$port" PLAYWRIGHT_WORKERS=1 \
  bun run test:e2e e2e/openbio/agent-chat-toggle.spec.ts) >"$e2e_log" 2>&1; then
  pass "Playwright agent/chat e2e (port $port)"
else
  fail "Playwright agent/chat e2e (port $port)"
  tail -60 "$e2e_log"
fi

rm -f "$typecheck_log" "$e2e_log"

export PATH="$HOME/.opencode/bin:$PATH"
oc_ver=$(opencode --version 2>/dev/null || echo "missing")
if [ "$oc_ver" = "1.19.6" ]; then
  pass "opencode CLI still pinned to 1.19.6"
else
  fail "opencode CLI version ($oc_ver)"
fi

exit "$FAIL"
