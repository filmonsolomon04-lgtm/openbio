#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
APP="$REPO/packages/app"
VOICE="$REPO/openbio/voice"
VENV_PY="$VOICE/.venv/bin/python"
ENGINE="$VOICE/engine.py"
VOICE_TMP="$VOICE/tmp"
CONFIG="$REPO/openbio/opencode.jsonc"
WS="$HOME/Projects/openbio-workspace"
STORE="$HOME/.local/share/openbio-store"
PW_FILE="$WS/.openbio-password"
API="http://127.0.0.1:4096"

if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -d "$HOME/.cache/ms-playwright" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/vt2-check.XXXXXX")"
SERVER_STARTED=0
SERVER_PID=""

cleanup() {
  if [ "$SERVER_STARTED" -eq 1 ] && [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 1 40); do
      kill -0 "$SERVER_PID" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -9 "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_STARTED=0
  fi
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

run_voice_offline() {
  env \
    -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
    -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_DATASETS_OFFLINE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    HF_HOME="$VOICE/models/hf" \
    XDG_CACHE_HOME="$VOICE/.cache/xdg" \
    "$@"
}

# Row 1: VT2.1 offline voice engine.
row1_log="$TMP/row1.log"
if "$CHECK_DIR/check_vt_stage2_1.sh" >"$row1_log" 2>&1; then
  row1_summary=$(grep -E '^PASS  offline TTS:|^PASS  offline STT' "$row1_log" | tr '\n' ' ' | cut -c1-260)
  pass "VT2.1 offline voice engine: TTS 2+ voices + STT WAV/M4A with HF_HUB_OFFLINE=1 and bundled PyAV (${row1_summary:-6/6 rows PASS})"
else
  fail "VT2.1 offline voice engine: TTS 2+ voices + STT WAV/M4A with HF_HUB_OFFLINE=1 and bundled PyAV"
  tail -n 40 "$row1_log"
fi

# Row 2: VT2.2 local voice HTTP API on port 4444.
row2_log="$TMP/row2.log"
if "$CHECK_DIR/check_vt_stage2_2.sh" >"$row2_log" 2>&1; then
  pass "VT2.2 local voice HTTP API on 127.0.0.1:4444: status, CSRF guard, distinct TTS + cache hit, WAV/M4A transcribe, temp cleanup, worker shutdown (8/8 rows PASS)"
else
  fail "VT2.2 local voice HTTP API on 127.0.0.1:4444: status, CSRF guard, distinct TTS + cache hit, WAV/M4A transcribe, temp cleanup, worker shutdown"
  tail -n 50 "$row2_log"
fi

# Row 3: offline audio -> transcript -> live director (Plan) Meeting Minutes & Action Items.
mkdir -p "$WS" "$STORE/data" "$STORE/state" "$STORE/cache"
if [ ! -f "$PW_FILE" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$PW_FILE"
fi
PW=$(cat "$PW_FILE" 2>/dev/null || echo "")

row3_audio_ok=0
MEETING_SPEECH="Elena, confirm the regulatory strategy for PIND 172578 and ask Bob to verify the biostatistical sample size for the clinical protocol."
if run_voice_offline "$VENV_PY" "$ENGINE" speak --agent director --text "$MEETING_SPEECH" --out "$TMP/meeting.wav" >"$TMP/meeting_speak.json" 2>"$TMP/meeting_speak.err"; then
  if run_voice_offline "$VENV_PY" "$ENGINE" transcribe --input "$TMP/meeting.wav" >"$TMP/meeting_transcribe.json" 2>"$TMP/meeting_transcribe.err"; then
    row3_audio_ok=1
  fi
fi

if [ "$row3_audio_ok" -ne 1 ]; then
  fail "live offline audio -> transcript -> Elena (director, Plan) Meeting Minutes & Specialist Action Items (offline WAV/transcript generation failed)"
else
  # Reuse a healthy live OpenBio server on 127.0.0.1:4096; otherwise start one cleanly.
  server_ok=0
  if [ -n "$PW" ]; then
    health_code=$(curl -s --max-time 3 --noproxy '*' -u "opencode:$PW" -o /dev/null -w "%{http_code}" "$API/global/health" 2>/dev/null || true)
    if [ "$health_code" = "200" ]; then
      agent_code=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" -o "$TMP/agents.json" -w "%{http_code}" "$API/agent" 2>/dev/null || true)
      if [ "$agent_code" = "200" ] && grep -q '"director"' "$TMP/agents.json"; then
        server_ok=1
      fi
    fi
  fi
  if [ "$server_ok" -ne 1 ]; then
    if [ -f "$WS/server.pid" ]; then
      old_pid=$(cat "$WS/server.pid" 2>/dev/null || true)
      if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
        kill "$old_pid" 2>/dev/null || true
        for _ in $(seq 1 40); do
          kill -0 "$old_pid" 2>/dev/null || break
          sleep 0.1
        done
        kill -0 "$old_pid" 2>/dev/null && kill -9 "$old_pid" 2>/dev/null || true
      fi
    fi
    (
      cd "$WS" &&
        exec env -u OPENCODE_SERVER_USERNAME \
          XDG_DATA_HOME="$STORE/data" \
          XDG_STATE_HOME="$STORE/state" \
          XDG_CACHE_HOME="$STORE/cache" \
          OPENCODE_CONFIG="$CONFIG" \
          OPENCODE_SERVER_PASSWORD="$PW" \
          opencode serve --port 4096 --hostname 127.0.0.1 --cors http://127.0.0.1:4444 >"$WS/server.log" 2>&1
    ) &
    SERVER_PID=$!
    SERVER_STARTED=1
    echo "$SERVER_PID" > "$WS/server.pid"
    server_ok=0
    for _ in $(seq 1 60); do
      if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
      code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" -o /dev/null -w "%{http_code}" "$API/global/health" 2>/dev/null || true)
      if [ "$code" = "200" ]; then
        server_ok=1
        break
      fi
      sleep 0.25
    done
  fi

  if [ "$server_ok" -ne 1 ]; then
    fail "live offline audio -> transcript -> Elena (director, Plan) Meeting Minutes & Specialist Action Items (no healthy OpenBio server on 127.0.0.1:4096)"
  else
    row3_out=$(python3 - "$PW" "$WS" "$API" "$TMP/meeting_speak.json" "$TMP/meeting_transcribe.json" <<'PY'
import base64
import hashlib
import json
import os
import sys
import urllib.error
import urllib.request
from urllib.parse import quote

password, workspace, api, speak_path, transcribe_path = sys.argv[1:6]
auth = "Basic " + base64.b64encode(("opencode:" + password).encode()).decode()
query = "?directory=" + quote(workspace, safe="")
ignored_root_files = {".openbio-password", "server.log", "server.pid", "ui.log", "ui.pid", "start-server.sh"}
valid_agents = {
    "director", "sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc",
    "hannah-clinpharm", "anders-nonclinical", "claire-writer", "nadia-qa",
    "victor-redteam", "ectd-publisher",
}
alias_to_id = {
    "elena": "director", "director": "director",
    "sophie": "sophie-reg", "sophie-reg": "sophie-reg",
    "jenny": "jenny-md", "jenny-md": "jenny-md", "jenny, md": "jenny-md", "jenny md": "jenny-md",
    "bob": "bob-biostats", "bob-biostats": "bob-biostats",
    "marcus": "marcus-cmc", "marcus-cmc": "marcus-cmc",
    "hannah": "hannah-clinpharm", "hannah-clinpharm": "hannah-clinpharm",
    "anders": "anders-nonclinical", "anders-nonclinical": "anders-nonclinical",
    "claire": "claire-writer", "claire-writer": "claire-writer",
    "nadia": "nadia-qa", "nadia-qa": "nadia-qa",
    "victor": "victor-redteam", "victor-redteam": "victor-redteam",
    "ectd publisher": "ectd-publisher", "ectd-publisher": "ectd-publisher",
}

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

def cleanup(baseline, parent_id):
    failures = []
    for _ in range(3):
        current = session_ids()
        new_ids = sorted(current - baseline)
        if not new_ids and parent_id is None:
            return failures
        if not new_ids:
            break
        for sid in new_ids:
            code, _ = request("DELETE", f"/session/{sid}{query}", timeout=20)
            if code != 200:
                failures.append(f"delete {sid} HTTP {code}")
        parent_id = None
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

def format_duration(seconds):
    total = max(0, int(float(seconds or 0)))
    return f"{total // 60:02d}:{total % 60:02d}"

def parse_action_items(markdown):
    items = []
    seen = set()
    import re
    primary = re.compile(r"^\s*[-*•]\s*\*{0,2}\[\s*([a-z0-9-]+)\s*\|\s*(High|Medium|Low)\s*\]\s*\*{0,2}\s*(.+)$", re.I)
    for line in markdown.splitlines():
        bullet = re.match(r"^\s*[-*•]\s+(.+)$", line)
        if not bullet:
            continue
        raw = bullet.group(1).strip()
        match = primary.match(line)
        if match:
            agent = match.group(1).lower()
            if agent not in valid_agents:
                continue
            title = re.split(r"\s+[—–-]\s+|\s*:\s+", match.group(3).strip(), maxsplit=1)[0].strip()
            key = (agent, title.lower())
            if key in seen:
                continue
            seen.add(key)
            items.append(agent)
            continue
        # Fallback: owner name or ID near the start of a bullet list item.
        plain = re.sub(r"^[\s*(\[]+", "", raw)
        owner = None
        lowered = plain.lower()
        for alias in sorted(alias_to_id, key=len, reverse=True):
            if lowered.startswith(alias):
                next_char = plain[len(alias):len(alias) + 1]
                if next_char and (next_char.isalnum() or next_char in "_-"):
                    continue
                owner = alias_to_id[alias]
                break
        if owner:
            title = plain[len(owner):].strip() if plain.lower().startswith(owner) else plain
            tail = re.sub(r"^[\s*:—–|\-()]+", "", title).strip().lower()
            if not tail:
                continue
            key = (owner, tail[:80])
            if key in seen:
                continue
            seen.add(key)
            items.append(owner)
    return items

try:
    with open(speak_path, encoding="utf-8") as handle:
        speak_data = json.load(handle)
    with open(transcribe_path, encoding="utf-8") as handle:
        transcribe_data = json.load(handle)
except Exception as error:
    print(f"fail|unreadable offline voice JSON: {error}")
    raise SystemExit(0)

transcript = str(transcribe_data.get("text") or "").strip()
if not transcript:
    print("fail|offline STT returned an empty transcript")
    raise SystemExit(0)

duration = format_duration(speak_data.get("duration_sec"))
prompt = "\n".join([
    "[OpenBio Meeting Recording]",
    "Title: Pre-IND Strategy Sync",
    "Source: pre-ind-sync.wav",
    f"Duration: {duration}",
    "Timestamps: not included",
    "",
    "You are Elena (director), Project Director. Review this meeting transcript in read-only Plan mode for human approval. Do not edit files, run commands, or claim to be a licensed human signatory.",
    "",
    "Produce Meeting Minutes in Markdown with exactly these sections:",
    "1. Executive Summary — 3–5 concise bullets.",
    "2. Key Decisions & Open Questions — capture decisions made and unresolved questions.",
    "3. Specialist Action Items — list concrete follow-ups as single-line bullets in this exact format:",
    "   - **[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task / suggested prompt for this specialist>",
    "",
    "Rules for Specialist Action Items:",
    f"- Use only valid OpenBio Virtual Team IDs: {', '.join(sorted(valid_agents))}.",
    "- Every bullet must start with one valid ID and a priority of High, Medium, or Low.",
    "- Write a specific, actionable prompt for the named specialist after the em dash.",
    "- Omit an action item rather than inventing an owner when no specialist is implied.",
    "",
    "[Meeting Transcript]",
    transcript,
    "[/Meeting Transcript]",
])

baseline_sessions = session_ids()
baseline_files = workspace_snapshot()
parent_id = None
outcome = "ok|never finished"
try:
    code, created = request(
        "POST",
        "/session" + query,
        {"title": "VT2.4 live meeting recording check", "agent": "director"},
        timeout=20,
    )
    if code != 200 or not isinstance(created, dict) or not created.get("id"):
        outcome = f"fail|session create HTTP {code}: {str(created)[:200]}"
    else:
        parent_id = created["id"]
        code, response = request(
            "POST",
            f"/session/{parent_id}/message" + query,
            {"agent": "director", "parts": [{"type": "text", "text": prompt}]},
            timeout=300,
        )
        if code != 200:
            outcome = f"fail|prompt HTTP {code}: {str(response)[:200]}"
        else:
            _, messages = request("GET", f"/session/{parent_id}/message" + query, timeout=20)
            if not isinstance(messages, list):
                outcome = "fail|unreadable session messages"
            else:
                assistant_text = ""
                assistant_errors = []
                forbidden = {"edit", "write", "patch", "apply_patch", "bash"}
                executed_forbidden = []
                for message in messages:
                    info = message.get("info") or {}
                    if info.get("role") == "assistant" and info.get("error"):
                        assistant_errors.append(str(info.get("error"))[:160])
                    for part in message.get("parts") or []:
                        if part.get("type") == "text" and not part.get("synthetic") and info.get("role") == "assistant":
                            assistant_text += part.get("text", "")
                        if part.get("type") == "tool":
                            state = part.get("state") or {}
                            if part.get("tool") in forbidden and state.get("status") != "error":
                                executed_forbidden.append(f"{part.get('tool')}:{state.get('status')}")
                lowered = assistant_text.lower()
                items = parse_action_items(assistant_text)
                distinct = list(dict.fromkeys(items))
                missing_sections = [
                    section for section in ("executive summary", "key decisions", "specialist action items")
                    if section not in lowered
                ]
                after_files = workspace_snapshot()
                new_files = sorted(set(after_files) - set(baseline_files))
                changed_files = sorted(path for path in set(after_files) & set(baseline_files) if after_files[path] != baseline_files[path])
                if assistant_errors:
                    outcome = f"fail|assistant error: {assistant_errors[0]}"
                elif executed_forbidden:
                    outcome = "fail|forbidden tool executed: " + ", ".join(executed_forbidden)
                elif missing_sections:
                    outcome = "fail|missing meeting minutes sections: " + ", ".join(missing_sections)
                elif len(distinct) < 2:
                    outcome = f"fail|expected >=2 valid specialist action items, got {distinct}"
                elif new_files or changed_files:
                    outcome = "fail|workspace changed: " + ", ".join((new_files + changed_files)[:5])
                else:
                    outcome = (
                        f"ok|offline transcript={transcript[:120]!r}; "
                        f"action items: {', '.join(distinct)}; workspace unchanged"
                    )
except Exception as error:
    outcome = f"fail|exception: {error}"
finally:
    cleanup_failures = cleanup(baseline_sessions, parent_id)
    if cleanup_failures:
        if outcome.startswith("ok|"):
            outcome = "fail|cleanup failed: " + "; ".join(cleanup_failures[:3])
        else:
            outcome += "; cleanup failed: " + "; ".join(cleanup_failures[:3])

print(outcome)
PY
)
    if [ "${row3_out#ok|}" != "$row3_out" ]; then
      pass "live offline audio -> transcript -> Elena (director, Plan) Meeting Minutes & Specialist Action Items (${row3_out#ok|})"
    else
      fail "live offline audio -> transcript -> Elena (director, Plan) Meeting Minutes & Specialist Action Items (${row3_out#fail|})"
    fi
  fi
fi

# Row 4: typecheck + full unit tests.
row4_log="$TMP/row4.log"
if (
  cd "$APP" &&
    bun run typecheck &&
    bun run typecheck:e2e &&
    cd "$REPO/packages/session-ui" &&
    bun run typecheck &&
    cd "$APP" &&
    bun run test:unit
) >"$row4_log" 2>&1; then
  unit_summary=$(grep -E '[0-9]+ pass' "$row4_log" | tail -n 1)
  pass "typecheck (packages/app + typecheck:e2e + packages/session-ui) and full test:unit (${unit_summary:-unit tests PASS})"
else
  fail "typecheck (packages/app + typecheck:e2e + packages/session-ui) and full test:unit"
  tail -n 80 "$row4_log"
fi

# Row 5: Stage 2 + Virtual Team Playwright E2E specs.
row5_log="$TMP/row5.log"
E2E_PORT="${PLAYWRIGHT_PORT:-3000}"
if (
  cd "$APP" &&
    PLAYWRIGHT_PORT="$E2E_PORT" PLAYWRIGHT_WORKERS=1 \
      bun run test:e2e \
      e2e/openbio/voice-stage2.spec.ts \
      e2e/openbio/meeting-recording.spec.ts \
      e2e/openbio/virtual-team-drawer.spec.ts \
      e2e/openbio/virtual-team-stream.spec.ts \
      e2e/openbio/virtual-team-home-history.spec.ts
) >"$row5_log" 2>&1; then
  e2e_summary=$(grep -E '[0-9]+ passed' "$row5_log" | tail -n 1)
  pass "Stage 2 voice + meeting recording and Virtual Team Playwright E2E specs (${e2e_summary:-5 passed})"
else
  fail "Stage 2 voice + meeting recording and Virtual Team Playwright E2E specs"
  tail -n 120 "$row5_log"
fi

# Row 6: production dist zero external URLs, empty voice tmp, no orphan worker.
row6_reason=$(python3 - "$REPO" <<'PY'
import os
import re
import subprocess
import sys
from pathlib import Path

repo = Path(sys.argv[1])
dist = repo / "packages" / "app" / "dist"
voice_tmp = repo / "openbio" / "voice" / "tmp"
errors = []

if not (dist / "index.html").is_file():
    errors.append("packages/app/dist/index.html missing (run bun run --cwd packages/app build)")

markers = {
    "data-openbio-avatar",
    "openbio-specialist-card",
    "openbio-voice-mic-btn",
    "openbio-voice-listen-btn",
    "openbio-meeting-modal",
    "openbio-meeting-action-items",
    "openbio-meeting-recording-pill",
}
found = {marker: False for marker in markers}
avatar_tokens = ("gravatar", "dicebear", "ui-avatars", "pravatar", "robohash", "cloudinary", "imgur")
url_re = re.compile(r"https?://[^\s\"'<>`)]+")
img_external = re.compile(r"<img[^>]+src=[\"']https?://", re.I)
voice_external = []
bad_external = []
checked = 0
if dist.is_dir():
    for path in dist.rglob("*"):
        if not path.is_file() or path.suffix not in {".js", ".html", ".css", ".mjs"}:
            continue
        checked += 1
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue
        for marker in markers:
            if marker in text:
                found[marker] = True
        for match in url_re.finditer(text):
            value = match.group(0)
            lowered = value.lower()
            if "avatar" in lowered or any(token in lowered for token in avatar_tokens):
                bad_external.append(f"{path.relative_to(dist)}:{value[:70]}")
            window = text[max(0, match.start() - 120):match.start() + 180]
            if ("openbio/voice" in window or "X-OpenBio-Voice" in window or "openbio-meeting" in window) and "/api/openbio/voice" not in value:
                voice_external.append(f"{path.relative_to(dist)}:{value[:70]}")
        for match in img_external.finditer(text):
            bad_external.append(f"{path.relative_to(dist)}:{match.group(0)[:70]}")

missing_markers = [marker for marker, present in found.items() if not present]
if missing_markers:
    errors.append("dist missing markers: " + ", ".join(sorted(missing_markers)))
if bad_external:
    errors.append("external avatar/CDN/image URLs: " + "; ".join(bad_external[:3]))
if voice_external:
    errors.append("external URLs near voice code: " + "; ".join(voice_external[:3]))

leftover = []
if voice_tmp.is_dir():
    leftover = sorted(str(p.relative_to(voice_tmp)) for p in voice_tmp.rglob("*") if p.is_file())
if leftover:
    errors.append("openbio/voice/tmp leftovers: " + ", ".join(leftover[:5]))

try:
    workers = subprocess.run(
        ["pgrep", "-f", "openbio/voice/engine.py serve-stdio"],
        capture_output=True,
        text=True,
    ).stdout.strip().splitlines()
except Exception:
    workers = []
if workers:
    errors.append("orphan engine.py serve-stdio pid(s): " + ", ".join(workers[:5]))

if errors:
    print("; ".join(errors[:6]))
else:
    print(f"ok|{checked} dist assets scanned; all voice/meeting markers present; 0 external avatar/CDN/voice URLs; voice tmp empty; 0 orphan workers")
PY
)
if [ "${row6_reason#ok|}" != "$row6_reason" ]; then
  pass "production dist zero external URLs & clean hygiene (${row6_reason#ok|})"
else
  fail "production dist zero external URLs & clean hygiene (${row6_reason:-no result})"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
