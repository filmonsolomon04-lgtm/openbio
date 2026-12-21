#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
APP="$REPO/packages/app"
CONFIG="$REPO/openbio/opencode.jsonc"
WS="$HOME/Projects/openbio-workspace"
API="http://127.0.0.1:4096"

if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -d "$HOME/.cache/ms-playwright" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"
fi

# Row 1: VT1.1 config, live /agent, strict read-only permissions, isolation, and behavior.
row1_log=$(mktemp)
if "$CHECK_DIR/check_vt_stage1_1.sh" >"$row1_log" 2>&1; then
  pass "VT1.1 Virtual Team config, live registration, read-only permissions, isolation, and behavior"
else
  fail "VT1.1 Virtual Team config, live registration, read-only permissions, isolation, and behavior"
  tail -n 60 "$row1_log"
fi
rm -f "$row1_log"

# Row 2: live director -> sophie-reg delegation, no file changes, full temporary/child cleanup.
PW=$(cat "$WS/.openbio-password" 2>/dev/null || echo "")
row2_out=$(
  python3 - "$PW" "$WS" "$API" <<'PY'
import base64
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import quote

password, workspace, api = sys.argv[1:4]
auth = "Basic " + base64.b64encode(("opencode:" + password).encode()).decode()
query = "?directory=" + quote(workspace, safe="")
ignored_root_files = {".openbio-password", "server.log", "server.pid", "ui.log", "ui.pid", "start-server.sh"}
parent_id = None
outcome = "ok|delegation completed"

def request(method, path, body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        api + path,
        data=data,
        method=method,
        headers={"Authorization": auth, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            raw = response.read().decode()
            return response.status, json.loads(raw) if raw.strip() else None
    except urllib.error.HTTPError as error:
        raw = error.read().decode()
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = raw[:300]
        return error.code, parsed

def session_ids():
    code, data = request("GET", "/session" + query, timeout=15)
    if code != 200 or not isinstance(data, list):
        return set()
    return {item.get("id") for item in data if isinstance(item, dict) and isinstance(item.get("id"), str)}

def workspace_snapshot():
    paths = {}
    for root, dirs, files in os.walk(workspace):
        rel_root = os.path.relpath(root, workspace).replace(os.sep, "/")
        if rel_root == ".":
            rel_root = ""
        if not rel_root:
            dirs[:] = [name for name in dirs if name not in {".git"}]
        for name in dirs:
            rel = (rel_root + "/" + name).lstrip("/")
            paths["dir:" + rel] = ""
        for name in files:
            rel = (rel_root + "/" + name).lstrip("/")
            if rel_root == "" and name in ignored_root_files:
                continue
            full = os.path.join(root, name)
            try:
                with open(full, "rb") as handle:
                    digest = hashlib.sha256(handle.read()).hexdigest()
            except Exception as error:
                digest = "unreadable:" + str(error)
            paths["file:" + rel] = digest
    return paths

def cleanup(baseline):
    failures = []
    for _ in range(3):
        current = session_ids()
        new_ids = sorted(current - baseline)
        if not new_ids and parent_id is None:
            return failures
        if not new_ids and parent_id is not None:
            current = session_ids()
            new_ids = sorted(current - baseline)
        if not new_ids:
            break
        for sid in new_ids:
            code, _ = request("DELETE", f"/session/{sid}{query}", timeout=20)
            if code != 200:
                failures.append(f"delete {sid} HTTP {code}")
    remaining = sorted(session_ids() - baseline)
    if remaining:
        for sid in remaining:
            code, _ = request("DELETE", f"/session/{sid}{query}", timeout=20)
            if code != 200:
                failures.append(f"delete {sid} HTTP {code}")
        remaining = sorted(session_ids() - baseline)
    if remaining:
        failures.append("remaining sessions: " + ", ".join(remaining[:5]))
    return failures

baseline_sessions = session_ids()
baseline_files = workspace_snapshot()
try:
    if not password:
        outcome = "fail|missing workspace password"
    else:
        code, created = request(
            "POST",
            "/session" + query,
            {"title": "VT1.3 live director to sophie-reg delegation check", "agent": "director"},
            timeout=20,
        )
        if code != 200 or not isinstance(created, dict) or not created.get("id"):
            outcome = f"fail|session create HTTP {code}: {str(created)[:240]}"
        else:
            parent_id = created["id"]
            preamble = "\n".join(
                [
                    "[Virtual Team Consult]",
                    "Requested specialist: Sophie (sophie-reg) · Regulatory Affairs.",
                    'You are Elena (director), Project Director. Delegate directly to the exact requested specialist: use the task tool with subagent_type "sophie-reg" (Sophie · Regulatory Affairs). Synthesize clearly attributed findings and finish with prioritized recommendations ready for Send to Agent →.',
                    "[/Virtual Team Consult]",
                ]
            )
            prompt = (
                preamble
                + "\n\nAsk Sophie to provide a 2-sentence regulatory note on pre-IND meeting readiness for a 505(b)(2) reformulation. Do not edit any files."
            )
            code, response = request(
                "POST",
                f"/session/{parent_id}/message" + query,
                {"agent": "director", "parts": [{"type": "text", "text": prompt}]},
                timeout=240,
            )
            if code != 200:
                outcome = f"fail|prompt HTTP {code}: {str(response)[:240]}"
            else:
                _, messages = request("GET", f"/session/{parent_id}/message" + query, timeout=20)
                if not isinstance(messages, list):
                    outcome = "fail|unreadable parent messages"
                else:
                    task_parts = []
                    assistant_errors = []
                    forbidden_tools = {"edit", "write", "patch", "apply_patch", "bash"}
                    executed_forbidden = []
                    for message in messages:
                        info = message.get("info") or {}
                        if info.get("role") == "assistant" and info.get("error"):
                            assistant_errors.append(str(info.get("error"))[:160])
                        for part in message.get("parts") or []:
                            if part.get("type") != "tool":
                                continue
                            state = part.get("state") or {}
                            if part.get("tool") in forbidden_tools and state.get("status") != "error":
                                executed_forbidden.append(f"{part.get('tool')}:{state.get('status')}")
                            if part.get("tool") == "task":
                                task_parts.append(part)
                    _, children = request("GET", f"/session/{parent_id}/children" + query, timeout=20)
                    child_list = children if isinstance(children, list) else []
                    target_task = next(
                        (
                            part
                            for part in task_parts
                            if isinstance((part.get("state") or {}).get("input"), dict)
                            and (part.get("state") or {}).get("input", {}).get("subagent_type") == "sophie-reg"
                        ),
                        None,
                    )
                    target_state = (target_task or {}).get("state") or {}
                    if assistant_errors:
                        outcome = "fail|assistant error: " + assistant_errors[0]
                    elif not target_task:
                        outcome = "fail|no sophie-reg task part found"
                    elif target_state.get("status") != "completed":
                        outcome = f"fail|sophie-reg task status {target_state.get('status')}: {str(target_state.get('error'))[:160]}"
                    elif executed_forbidden:
                        outcome = "fail|forbidden tool executed: " + ", ".join(executed_forbidden)
                    elif not any(child.get("agent") == "sophie-reg" for child in child_list if isinstance(child, dict)):
                        outcome = "fail|no sophie-reg child session found"
                    else:
                        child_output = ""
                        target_children = [child for child in child_list if isinstance(child, dict) and child.get("agent") == "sophie-reg"]
                        for child in target_children:
                            _, child_messages = request("GET", f"/session/{child.get('id')}/message" + query, timeout=20)
                            for message in child_messages if isinstance(child_messages, list) else []:
                                info = message.get("info") or {}
                                if info.get("role") == "assistant" and info.get("error"):
                                    assistant_errors.append(str(info.get("error"))[:160])
                                for part in message.get("parts") or []:
                                    if part.get("type") == "text" and not part.get("synthetic"):
                                        child_output += part.get("text", "")
                                    if part.get("type") == "tool":
                                        state = part.get("state") or {}
                                        if part.get("tool") in forbidden_tools and state.get("status") != "error":
                                            executed_forbidden.append(f"{part.get('tool')}:{state.get('status')}")
                        after_files = workspace_snapshot()
                        new_files = sorted(set(after_files) - set(baseline_files))
                        changed_files = sorted(
                            path for path in set(after_files) & set(baseline_files) if after_files[path] != baseline_files[path]
                        )
                        if assistant_errors:
                            outcome = "fail|child assistant error: " + assistant_errors[0]
                        elif executed_forbidden:
                            outcome = "fail|forbidden child tool executed: " + ", ".join(executed_forbidden)
                        elif new_files or changed_files:
                            outcome = "fail|workspace changed: " + ", ".join((new_files + changed_files)[:5])
                        elif not child_output.strip():
                            outcome = "fail|sophie-reg child returned no text"
                        else:
                            outcome = f"ok|sophie-reg task completed with findings and no file changes"
except Exception as error:
    outcome = f"fail|exception: {error}"
finally:
    cleanup_failures = cleanup(baseline_sessions)
    if cleanup_failures:
        if outcome.startswith("ok|"):
            outcome = "fail|cleanup failed: " + "; ".join(cleanup_failures[:3])
        else:
            outcome += "; cleanup failed: " + "; ".join(cleanup_failures[:3])

print(outcome)
PY
)
if [ "${row2_out#ok|}" != "$row2_out" ]; then
  pass "live director → sophie-reg delegation completes without files or session leaks (${row2_out#ok|})"
else
  fail "live director → sophie-reg delegation completes without files or session leaks (${row2_out#fail|})"
fi

# Row 3: packages/app typecheck (src + e2e) and unit tests.
row3_log=$(mktemp)
if (cd "$APP" && bun run typecheck && bun run typecheck:e2e && bun run test:unit) >"$row3_log" 2>&1; then
  unit_summary=$(grep -E '[0-9]+ pass' "$row3_log" | tail -n 1)
  pass "packages/app typecheck + typecheck:e2e + test:unit (${unit_summary:-0 fail})"
else
  fail "packages/app typecheck + typecheck:e2e + test:unit"
  tail -n 80 "$row3_log"
fi
rm -f "$row3_log"

# Row 4: Playwright Virtual Team E2E specs.
row4_log=$(mktemp)
E2E_PORT="${PLAYWRIGHT_PORT:-3000}"
if (cd "$APP" && PLAYWRIGHT_PORT="$E2E_PORT" PLAYWRIGHT_WORKERS=1 \
  bun run test:e2e e2e/openbio/virtual-team-drawer.spec.ts e2e/openbio/virtual-team-stream.spec.ts e2e/openbio/virtual-team-home-history.spec.ts) >"$row4_log" 2>&1; then
  pass "Playwright Virtual Team home, History, drawer, and stream E2E specs (port $E2E_PORT)"
else
  fail "Playwright Virtual Team home, History, drawer, and stream E2E specs (port $E2E_PORT)"
  tail -n 100 "$row4_log"
fi
rm -f "$row4_log"

# Row 5: rebuilt dist contains local inline Virtual Team avatars and no external avatar CDN URLs.
row5_out=$(
  python3 - "$APP/dist" <<'PY'
import os
import re
import sys

dist = sys.argv[1]
if not os.path.isdir(dist):
    print("fail|packages/app/dist is missing")
    raise SystemExit(0)

markers = {"data-openbio-avatar": False, "openbio-specialist-card": False, "data-avatar-mode": False, "data-portrait-mode": False}
avatar_tokens = ("gravatar", "dicebear", "ui-avatars", "pravatar", "robohash", "cloudinary", "imgur")
url_pattern = re.compile(r"https?://[^\s\"'<>`)]+")
img_external = re.compile(r"<img[^>]+src=[\"']https?://", re.IGNORECASE)
bad = []
checked = 0
portrait_files = []
for root, _, files in os.walk(dist):
    for name in files:
        if name.endswith(".webp"):
            portrait_files.append(os.path.join(root, name))
for root, _, files in os.walk(dist):
    for name in files:
        if not name.endswith((".js", ".html", ".css", ".mjs")):
            continue
        path = os.path.join(root, name)
        checked += 1
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as handle:
                text = handle.read()
        except Exception:
            continue
        for marker in markers:
            if marker in text:
                markers[marker] = True
        for match in url_pattern.finditer(text):
            value = match.group(0).lower()
            if "avatar" in value or any(token in value for token in avatar_tokens):
                bad.append(os.path.relpath(path, dist) + ":" + match.group(0)[:80])
        for match in img_external.finditer(text):
            bad.append(os.path.relpath(path, dist) + ":" + match.group(0)[:80])

if not all(markers.values()):
    missing = ", ".join(name for name, found in markers.items() if not found)
    print(f"fail|rebuilt dist is missing Virtual Team markers: {missing}")
elif len(portrait_files) < 10:
    print(f"fail|expected 10 bundled local .webp portraits in dist, found {len(portrait_files)}")
elif bad:
    print("fail|external avatar URLs in dist: " + ", ".join(bad[:5]))
else:
    total_kb = sum(os.path.getsize(path) for path in portrait_files) / 1024
    print(f"ok|{len(portrait_files)} bundled local .webp portraits ({total_kb:.1f} KB) and photo-mode tile markers present in dist, 0 external avatar URLs across {checked} assets")
PY
)
if [ "${row5_out#ok|}" != "$row5_out" ]; then
  pass "rebuilt packages/app/dist has local portraits and zero external avatar CDN URLs (${row5_out#ok|})"
else
  fail "rebuilt packages/app/dist has local portraits and zero external avatar CDN URLs (${row5_out#fail|})"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
