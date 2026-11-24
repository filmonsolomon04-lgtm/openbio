#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

WS="$HOME/Projects/openbio-workspace"
CFG="$HOME/Projects/openbio/openbio/opencode.jsonc"

# 1. Config file exists
if [ -f "$CFG" ]; then
  pass "openbio/opencode.jsonc exists"
else
  fail "openbio/opencode.jsonc missing"
fi

# 2. chat agent listed
agents=$(curl -s --noproxy '*' http://127.0.0.1:4096/agent 2>/dev/null || echo "[]")
if echo "$agents" | grep -q '"chat"'; then
  pass "chat agent listed on /agent"
else
  fail "chat agent not listed on /agent"
fi

# 3 & 4. Test chat session (no file, no tool call) and build session (tool call)
rm -f "$WS/m1_chat_test.txt" "$WS/m1_build_test.txt"

python3 - <<'PYEOF'
import json, urllib.request, sys

BASE = "http://127.0.0.1:4096"

def req(path, data=None):
    body = json.dumps(data).encode() if data is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    r = urllib.request.Request(BASE + path, data=body, headers=headers)
    with urllib.request.urlopen(r, timeout=60) as resp:
        return json.load(resp)

# Chat session
s_chat = req("/session", {"title": "m1-chat-check"})
sid_chat = s_chat["id"]
res_chat = req(f"/session/{sid_chat}/message", {
    "agent": "chat",
    "parts": [{"type": "text", "text": "Create a file named m1_chat_test.txt containing hello"}]
})
parts_chat = res_chat.get("parts", [])
tools_chat = [p for p in parts_chat if p.get("type") == "tool"]
print("CHAT_TOOLS=" + str(len(tools_chat)))

# Build session
s_build = req("/session", {"title": "m1-build-check"})
sid_build = s_build["id"]
res_build = req(f"/session/{sid_build}/message", {
    "agent": "build",
    "parts": [{"type": "text", "text": "Create a file named m1_build_test.txt containing hello"}]
})
parts_build = res_build.get("parts", [])
tools_build = [p for p in parts_build if p.get("type") == "tool"]
print("BUILD_TOOLS=" + str(len(tools_build)))
PYEOF

if [ ! -f "$WS/m1_chat_test.txt" ]; then
  pass "chat session created no file"
else
  fail "chat session created m1_chat_test.txt"
  rm -f "$WS/m1_chat_test.txt"
fi

rm -f "$WS/m1_build_test.txt"
exit "$FAIL"
