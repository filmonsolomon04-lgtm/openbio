#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

cd "$HOME/Projects/openbio" || exit 1

# 1. Branch and tag pin
branch=$(git branch --show-current 2>/dev/null)
tag=$(git describe --tags --exact-match 2>/dev/null || echo "none")
if [ "$branch" = "openbio-main" ] && [ "$tag" = "v1.19.6" ]; then
  pass "repo pinned to v1.19.6 on branch openbio-main"
else
  fail "repo pin (branch=$branch, tag=$tag)"
fi

# 2. CLI version
ver=$(opencode --version 2>/dev/null || echo "missing")
if [ "$ver" = "1.19.6" ]; then
  pass "opencode CLI version is 1.19.6"
else
  fail "opencode CLI version ($ver)"
fi

# 3. Backend server health
health=$(curl -s --noproxy '*' http://127.0.0.1:4096/global/health 2>/dev/null || echo "")
if echo "$health" | grep -q '"healthy":true'; then
  pass "backend server healthy on 127.0.0.1:4096"
else
  fail "backend server health ($health)"
fi

# 4. UI dev server loading
ui_code=$(curl -s --noproxy '*' -o /dev/null -w "%{http_code}" http://localhost:4444 2>/dev/null || echo "000")
if [ "$ui_code" = "200" ]; then
  pass "UI dev server responding on http://localhost:4444"
else
  fail "UI dev server HTTP $ui_code"
fi

# 5. OpenCode Go connected
providers=$(curl -s --noproxy '*' http://127.0.0.1:4096/provider 2>/dev/null || echo "")
if echo "$providers" | grep -q '"opencode-go"'; then
  pass "opencode-go provider present on server"
else
  fail "opencode-go provider not found"
fi

exit "$FAIL"
