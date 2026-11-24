#!/usr/bin/env bash
set -u

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

WS="$HOME/Projects/openbio-workspace"
PW_FILE="$WS/.openbio-password"
PW=$(cat "$PW_FILE" 2>/dev/null || echo "")

# Row 1: Defect 1 - prove session isolation directly through the HTTP API.
if [ -z "$PW" ]; then
  fail "new session API message list isolated (0 prior messages) - missing $PW_FILE"
else
  API=""
  for candidate in "http://127.0.0.1:4096" "http://127.0.0.1:4444"; do
    code=$(curl -s --max-time 2 --noproxy '*' -o /dev/null -w "%{http_code}" \
      -u "opencode:$PW" "$candidate/global/health" || echo 000)
    if [ "$code" = "200" ]; then
      API="$candidate"
      break
    fi
  done

  if [ -z "$API" ]; then
    fail "new session API message list isolated (0 prior messages) - no authenticated server on 4096/4444"
  else
    OPENBIO_API="$API" OPENBIO_PW="$PW" python3 - <<'PY'
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

base = os.environ["OPENBIO_API"].rstrip("/")
password = os.environ["OPENBIO_PW"]
auth = base64.b64encode(("opencode:" + password).encode()).decode()


def request(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        base + path,
        method=method,
        data=data,
        headers={"Authorization": "Basic " + auth, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode(errors="replace")
    except Exception as error:
        return 0, str(error)


def decode(body):
    try:
        return json.loads(body)
    except Exception:
        return None


def texts_in(messages):
    found = []
    for message in messages:
        for part in message.get("parts") or []:
            text = part.get("text")
            if isinstance(text, str) and text.strip():
                found.append(text.strip())
    return found


def fail(message):
    sys.stderr.write(message + "\n")
    sys.exit(1)


marker = "OPENBIO_M4_DEFECT1_%s_%s" % (time.time_ns(), uuid.uuid4().hex[:8])
prior_markers = [marker]
created = []

try:
    status, body = request("POST", "/session", {"title": "m4-defect1-api-source", "agent": "build"})
    session = decode(body)
    source = session.get("id") if status == 200 and isinstance(session, dict) else None
    if not source:
        fail("could not create source session (HTTP %s)" % status)
    created.append(source)

    status, body = request(
        "POST",
        "/session/%s/message" % source,
        {"noReply": True, "parts": [{"type": "text", "text": marker}]},
    )
    source_ready = False
    if status == 200:
        status, body = request("GET", "/session/%s/message" % source)
        messages = decode(body)
        if status == 200 and isinstance(messages, list) and marker in body:
            source_ready = True

    # Fallback: use an existing non-empty session as the prior-conversation source.
    if not source_ready:
        status, body = request("GET", "/session")
        sessions = decode(body)
        if status == 200 and isinstance(sessions, list):
            for session in sessions:
                sid = session.get("id")
                if not sid or sid == source:
                    continue
                status, body = request("GET", "/session/%s/message" % sid)
                messages = decode(body)
                if status != 200 or not isinstance(messages, list) or not messages:
                    continue
                prior_markers = texts_in(messages)
                if prior_markers:
                    source = sid
                    source_ready = True
                    break

    if not source_ready:
        fail("could not establish a non-empty source session")

    failures = []
    for agent in ("build", "chat"):
        status, body = request(
            "POST", "/session", {"title": "m4-defect1-api-new-" + agent, "agent": agent}
        )
        session = decode(body)
        sid = session.get("id") if status == 200 and isinstance(session, dict) else None
        if not sid:
            failures.append("%s session creation failed (HTTP %s)" % (agent, status))
            continue
        created.append(sid)

        status, body = request("GET", "/session/%s/message" % sid)
        messages = decode(body)
        if status != 200 or not isinstance(messages, list):
            failures.append("%s message list unreadable (HTTP %s)" % (agent, status))
            continue
        if len(messages) != 0:
            failures.append("%s session has %d message(s)" % (agent, len(messages)))
            continue
        if any(prior in body for prior in prior_markers):
            failures.append("%s session contains a prior marker" % agent)

    if failures:
        fail("; ".join(failures))
finally:
    for sid in reversed(created):
        request("DELETE", "/session/%s" % sid)

PY
    if [ "$?" -eq 0 ]; then
      pass "new session API message list isolated (0 prior messages)"
    else
      fail "new session API message list isolated (0 prior messages)"
    fi
  fi
fi

# Row 2: Defect 2 - run check_m2 under the OpenBio server's isolated cache with no
# explicit Playwright browser path, so browser discovery must come from check_m2's fix.
CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
defect2_log=$(mktemp)
if env -u PLAYWRIGHT_BROWSERS_PATH XDG_CACHE_HOME="$HOME/.local/share/openbio-store/cache" \
  "$CHECK_DIR/check_m2.sh" >"$defect2_log" 2>&1; then
  pass "Defect 2 Playwright row passes under isolated XDG_CACHE_HOME"
else
  fail "Defect 2 Playwright row passes under isolated XDG_CACHE_HOME"
  tail -n 60 "$defect2_log"
fi
rm -f "$defect2_log"

exit "$FAIL"
