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
VOICE_TMP="$VOICE/tmp"
CONFIG="$REPO/openbio/opencode.jsonc"
WS="$HOME/Projects/openbio-workspace"
PW_FILE="$WS/.openbio-password"
API="http://127.0.0.1:4096"
VOICE_API="http://127.0.0.1:4444"

if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -d "$HOME/.cache/ms-playwright" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"
fi

mkdir -p "$WS" "$HOME/.local/share/openbio-store/data" "$HOME/.local/share/openbio-store/state" "$HOME/.local/share/openbio-store/cache"
if [ ! -f "$PW_FILE" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$PW_FILE"
fi
PW=$(cat "$PW_FILE" 2>/dev/null || echo "")

TMP="$(mktemp -d "${TMPDIR:-/tmp}/vt4-check.XXXXXX")"
SESSION_FILE="$TMP/live-session-id"
SERVER_PID=""
SERVER_STARTED=0

list_worker_pids() {
  pgrep -f "openbio/voice/engine.py serve-stdio" 2>/dev/null | sort -n | tr '\n' ' ' || true
}

extra_worker_pids() {
  local extras=""
  for pid in $(list_worker_pids); do
    case " ${BASELINE_WORKERS} " in
      *" ${pid} "*) ;;
      *) extras="$extras $pid" ;;
    esac
  done
  echo "$extras" | sed 's/^ *//'
}

cleanup_new_workers() {
  local pid
  for pid in $(extra_worker_pids); do
    kill "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 20); do
    [ -z "$(extra_worker_pids)" ] && break
    sleep 0.1
  done
  for pid in $(extra_worker_pids); do
    kill -9 "$pid" 2>/dev/null || true
  done
}

BASELINE_WORKERS="$(list_worker_pids)"

cleanup() {
  if [ -s "$SESSION_FILE" ]; then
    sid="$(cat "$SESSION_FILE" 2>/dev/null || true)"
    if [ -n "$sid" ]; then
      for _ in $(seq 1 3); do
        code=$(curl -s --max-time 10 --noproxy '*' -u "opencode:$PW" -X DELETE \
          -o /dev/null -w "%{http_code}" \
          "$API/session/$sid?directory=$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$WS")" \
          2>/dev/null || true)
        [ "$code" = "200" ] && break
        sleep 0.2
      done
    fi
  fi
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
  cleanup_new_workers
  find "$VOICE_TMP" -maxdepth 1 -type f \( -name 'tts-*' -o -name 'stt-*' \) -delete 2>/dev/null || true
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

# Row 1: typechecks and full unit suite.
row1_log="$TMP/row1.log"
if (
  cd "$APP" &&
    bun run typecheck &&
    bun run typecheck:e2e &&
    cd "$REPO/packages/session-ui" &&
    bun run typecheck &&
    cd "$APP" &&
    bun run test:unit
) >"$row1_log" 2>&1; then
  unit_summary=$(grep -E '[0-9]+ pass' "$row1_log" | tail -n 1)
  pass "typecheck (packages/app + typecheck:e2e + packages/session-ui) and full test:unit (${unit_summary:-unit tests PASS})"
else
  fail "typecheck (packages/app + typecheck:e2e + packages/session-ui) and full test:unit"
  tail -n 80 "$row1_log"
fi

# Row 2: Team Huddle Playwright E2E.
row2_log="$TMP/row2.log"
E2E_PORT="${PLAYWRIGHT_PORT:-3000}"
if (
  cd "$APP" &&
    PLAYWRIGHT_PORT="$E2E_PORT" PLAYWRIGHT_WORKERS=1 \
      bun run test:e2e e2e/openbio/team-huddle.spec.ts
) >"$row2_log" 2>&1; then
  e2e_summary=$(grep -E '[0-9]+ passed' "$row2_log" | tail -n 1)
  pass "Team Huddle Playwright E2E: 2–4 animated tiles, Strategy + Mock FDA exchanges, transcript/Gap List, Hands-Free VAD, Export Minutes, Agent handoff, 0 external requests (${e2e_summary:-passed})"
else
  fail "Team Huddle Playwright E2E: 2–4 animated tiles, Strategy + Mock FDA exchanges, transcript/Gap List, Hands-Free VAD, Export Minutes, Agent handoff, 0 external requests"
  tail -n 120 "$row2_log"
fi

# Row 3: live read-only multi-specialist Mock FDA Pre-IND exchange on 4096.
server_ok=0
if [ -n "$PW" ]; then
  health_code=$(curl -s --max-time 3 --noproxy '*' -u "opencode:$PW" -o /dev/null -w "%{http_code}" "$API/global/health" 2>/dev/null || true)
  if [ "$health_code" = "200" ]; then
    agent_code=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" -o "$TMP/agents.json" -w "%{http_code}" "$API/agent" 2>/dev/null || true)
    if [ "$agent_code" = "200" ] && grep -q '"sophie-reg"' "$TMP/agents.json" && grep -q '"bob-biostats"' "$TMP/agents.json"; then
      server_ok=1
    fi
  fi
fi
if [ "$server_ok" -ne 1 ]; then
  if [ -f "$WS/server.pid" ]; then
    old_pid=$(cat "$WS/server.pid" 2>/dev/null || true)
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      echo "INFO  existing server pid $old_pid is not healthy; starting a fresh server on 4096"
    fi
  fi
  echo "INFO  starting local OpenBio backend on 127.0.0.1:4096"
  (
    cd "$WS" &&
      exec env -u OPENCODE_SERVER_USERNAME \
        XDG_DATA_HOME="$HOME/.local/share/openbio-store/data" \
        XDG_STATE_HOME="$HOME/.local/share/openbio-store/state" \
        XDG_CACHE_HOME="$HOME/.local/share/openbio-store/cache" \
        OPENCODE_CONFIG="$CONFIG" \
        OPENCODE_SERVER_PASSWORD="$PW" \
        opencode serve --port 4096 --hostname 127.0.0.1 --cors http://127.0.0.1:4444 >"$WS/server.log" 2>&1
  ) &
  SERVER_PID=$!
  SERVER_STARTED=1
  echo "$SERVER_PID" > "$WS/server.pid"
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
  fail "live read-only multi-specialist Mock FDA Pre-IND exchange on 127.0.0.1:4096 (no healthy local backend)"
else
  row3_out=$(python3 - "$PW" "$WS" "$API" "$SESSION_FILE" <<'PY'
import base64
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
from urllib.parse import quote

password, workspace, api, session_file = sys.argv[1:5]
auth = "Basic " + base64.b64encode(("opencode:" + password).encode()).decode()
query = "?directory=" + quote(workspace, safe="")
ignored_root_files = {".openbio-password", "server.log", "server.pid", "ui.log", "ui.pid", "start-server.sh"}
valid_agents = {
    "director", "sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc",
    "hannah-clinpharm", "anders-nonclinical", "claire-writer", "nadia-qa",
    "victor-redteam", "ectd-publisher",
}
action_re = re.compile(
    r"^\s*(?:[-*•]|\d+[.)])\s*\*{0,2}\[\s*([a-z0-9-]+)\s*\|\s*(High|Medium|Low)\s*\]\s*\*{0,2}\s*(.+)$",
    re.I,
)
rank = {"High": 0, "Medium": 1, "Low": 2}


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
        if not new_ids:
            break
        for sid in new_ids:
            code, _ = request("DELETE", f"/session/{sid}{query}", timeout=20)
            if code != 200:
                failures.append(f"delete {sid} HTTP {code}")
    remaining = sorted(session_ids() - baseline)
    if remaining:
        failures.append("remaining sessions: " + ", ".join(remaining[:5]))
    if not failures:
        try:
            if os.path.exists(session_file):
                os.remove(session_file)
        except OSError:
            pass
    return failures


def last_assistant_text(messages):
    for message in reversed(messages if isinstance(messages, list) else []):
        info = message.get("info") or {}
        if info.get("role") != "assistant":
            continue
        text = ""
        for part in message.get("parts") or []:
            if part.get("type") == "text" and not part.get("synthetic") and not part.get("ignored"):
                text += part.get("text", "")
        return text.strip()
    return ""


def scan_messages(messages):
    assistant_errors = []
    executed_forbidden = []
    forbidden = {"edit", "write", "patch", "apply_patch", "bash"}
    for message in messages if isinstance(messages, list) else []:
        info = message.get("info") or {}
        if info.get("role") == "assistant" and info.get("error"):
            assistant_errors.append(str(info.get("error"))[:160])
        for part in message.get("parts") or []:
            if part.get("type") == "tool":
                state = part.get("state") or {}
                if part.get("tool") in forbidden and state.get("status") != "error":
                    executed_forbidden.append(f"{part.get('tool')}:{state.get('status')}")
    return assistant_errors, executed_forbidden


def parse_actions(markdown):
    items = []
    seen = set()
    for line in markdown.splitlines():
        match = action_re.match(line)
        if not match:
            continue
        agent = match.group(1).lower()
        if agent not in valid_agents:
            continue
        priority = match.group(2).capitalize()
        rest = match.group(3).strip()
        key = (agent, priority, rest.lower())
        if key in seen:
            continue
        seen.add(key)
        items.append((agent, priority, rest))
    return items


def envelope(topic, speaker, agent, wrap_up, question, body):
    return "\n".join(
        [
            "[OpenBio Team Huddle]",
            "Mode: mock-fda-pre-ind",
            f"Topic: {topic}",
            f"Speaker: {speaker}",
            f"Agent: {agent}",
            f"WrapUp: {'true' if wrap_up else 'false'}",
            f"Question: {question}",
            "[/OpenBio Team Huddle]",
            "",
            body,
        ]
    )


def prompt_body(speaker, agent, lens, topic, question, prior, wrap_up):
    lines = []
    if wrap_up:
        lines.append(
            f"You are Elena (director) · Project Director, closing this Mock FDA Pre-IND Meeting Rehearsal."
        )
        lines.append(
            "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory."
        )
        lines.append("Agency focus: FDA Pre-IND alignment and briefing package questions.")
        lines.append(f"Meeting topic: {topic}")
        lines.append(f"Current question from the user: {question}")
        if prior:
            lines.append("Prior huddle turns (build on these without repeating them):")
            for speaker_name, agent_id, text in prior:
                lines.append(f"- {speaker_name} ({agent_id}): {text}")
        lines.append(
            "Give a concise 3-sentence synthesis in plain spoken English, then present a Prioritized Agency Gap List ranked by severity from High to Medium to Low. No long tables and no preamble boilerplate."
        )
        lines.append(
            "List every concrete agency deficiency gap as single-line bullets in this exact format:"
        )
        lines.append("- **[<agentId> | <High|Medium|Low>]** <Gap Title> — <Remediation action>")
        lines.append(
            "Sort the gap bullets with High severity first, then Medium, then Low (High → Medium → Low). Include specialist-tagged gaps for sophie-reg and bob-biostats."
        )
    else:
        lines.append(
            f"You are {speaker} ({agent}) · {lens[1]}, serving on a Mock FDA Pre-IND Meeting Rehearsal."
        )
        lines.append(
            "Inspect relevant workspace drafts and documents in read-only Plan mode if they are present. Challenge the current PIND 172578 briefing package from your specific agency division lens: "
            + lens[0]
            + "."
        )
        lines.append("Agency focus: FDA Pre-IND alignment and briefing package questions.")
        lines.append(
            "Deliver 1–2 sharp, concrete deficiency risks or agency questions in concise spoken English (3–5 sentences). Use no long tables and no preamble boilerplate. Build directly on prior panel members' points without repeating them."
        )
        lines.append(
            "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory."
        )
        lines.append(f"Meeting topic: {topic}")
        lines.append(f"Current question from the user: {question}")
        if prior:
            lines.append("Prior huddle turns (build on these without repeating them):")
            for speaker_name, agent_id, text in prior:
                lines.append(f"- {speaker_name} ({agent_id}): {text}")
        lines.append(
            "Finish with structured gap action items as single-line bullets in this exact format:"
        )
        lines.append("- **[<agentId> | <High|Medium|Low>]** <Gap Title> — <Remediation action>")
        lines.append("Use High, Medium, or Low severity to rank agency impact.")
    lines.append(
        "Use only valid OpenBio Virtual Team specialist IDs: " + ", ".join(sorted(valid_agents)) + "."
    )
    lines.append("Omit an action item rather than inventing an owner when no specialist is implied.")
    return "\n".join(lines)


topic = "VT4.3 Live Mock FDA Pre-IND Check"
question = "Run the opening Mock FDA Pre-IND agency challenge against our current briefing package."
lenses = {
    "sophie-reg": ("Regulatory pathway and agency questions", "Regulatory Affairs"),
    "bob-biostats": ("Biostatistics power and estimands", "Biostatistician"),
}

baseline_sessions = session_ids()
baseline_files = workspace_snapshot()
session_id = None
outcome = "ok|never finished"
try:
    code, created = request(
        "POST",
        "/session" + query,
        {"title": "VT4.3 live Mock FDA Pre-IND check", "agent": "plan"},
        timeout=20,
    )
    if code != 200 or not isinstance(created, dict) or not created.get("id"):
        outcome = f"fail|session create HTTP {code}: {str(created)[:200]}"
    else:
        session_id = created["id"]
        with open(session_file, "w", encoding="utf-8") as handle:
            handle.write(session_id)
        turns = [
            ("sophie-reg", "Sophie"),
            ("bob-biostats", "Bob"),
            ("director", "Elena"),
        ]
        prior = []
        replies = {}
        for agent, speaker in turns:
            wrap_up = agent == "director"
            lens = lenses.get(agent, ("Project-wide synthesis", "Project Director"))
            body = prompt_body(speaker, agent, lens, topic, question, prior, wrap_up)
            prompt = envelope(topic, speaker, agent, wrap_up, question, body)
            code, response = request(
                "POST",
                f"/session/{session_id}/message" + query,
                {"agent": agent, "parts": [{"type": "text", "text": prompt}]},
                timeout=300,
            )
            if code != 200:
                outcome = f"fail|{agent} prompt HTTP {code}: {str(response)[:200]}"
                break
            code, messages = request("GET", f"/session/{session_id}/message" + query, timeout=30)
            if code != 200 or not isinstance(messages, list):
                outcome = f"fail|unreadable messages after {agent} HTTP {code}"
                break
            reply = last_assistant_text(messages)
            if not reply:
                outcome = f"fail|{agent} returned an empty reply"
                break
            replies[agent] = reply
            prior.append((speaker, agent, reply))
        else:
            code, messages = request("GET", f"/session/{session_id}/message" + query, timeout=30)
            messages = messages if isinstance(messages, list) else []
            assistant_errors, executed_forbidden = scan_messages(messages)
            items1 = parse_actions(replies.get("sophie-reg", ""))
            items2 = parse_actions(replies.get("bob-biostats", ""))
            items3 = parse_actions(replies.get("director", ""))
            agents3 = {agent for agent, _, _ in items3}
            priorities3 = [rank[priority] for _, priority, _ in items3]
            after_files = workspace_snapshot()
            new_files = sorted(set(after_files) - set(baseline_files))
            changed_files = sorted(
                path for path in set(after_files) & set(baseline_files) if after_files[path] != baseline_files[path]
            )
            if assistant_errors:
                outcome = "fail|assistant error: " + assistant_errors[0]
            elif executed_forbidden:
                outcome = "fail|forbidden tool executed: " + ", ".join(executed_forbidden)
            elif new_files or changed_files:
                outcome = "fail|workspace changed: " + ", ".join((new_files + changed_files)[:5])
            elif not items1:
                outcome = "fail|sophie-reg returned no structured action item"
            elif not items2:
                outcome = "fail|bob-biostats returned no structured action item"
            elif not {"sophie-reg", "bob-biostats"}.issubset(agents3):
                outcome = f"fail|Elena gap list missing specialist tags, got {sorted(agents3)}"
            elif priorities3 != sorted(priorities3):
                outcome = f"fail|Elena gap list is not prioritized High→Medium→Low: {[p for _, p, _ in items3]}"
            else:
                outcome = (
                    "ok|3 live Mock FDA turns succeeded; "
                    f"sophie items={len(items1)}, bob items={len(items2)}, Elena gap tags={sorted(agents3)}; "
                    "workspace unchanged"
                )
except Exception as error:
    outcome = f"fail|exception: {error}"
finally:
    cleanup_failures = cleanup(baseline_sessions)
    if cleanup_failures:
        if outcome.startswith("ok|"):
            outcome = "fail|cleanup failed: " + "; ".join(cleanup_failures[:3])
        else:
            outcome += "; cleanup failed: " + "; ".join(cleanup_failures[:3])
    if session_id:
        with open(session_file, "w", encoding="utf-8") as handle:
            handle.write("")

print(outcome)
PY
)
  if [ "${row3_out#ok|}" != "$row3_out" ]; then
    pass "live read-only multi-specialist Mock FDA Pre-IND exchange on 127.0.0.1:4096 (${row3_out#ok|})"
  else
    fail "live read-only multi-specialist Mock FDA Pre-IND exchange on 127.0.0.1:4096 (${row3_out#fail|})"
  fi
fi

# Row 4: local Piper voice check for Huddle tiles on 4444.
row4_out="fail|voice status unavailable"
if [ -n "$PW" ]; then
  status_code=$(curl -s --max-time 20 --noproxy '*' -u "opencode:$PW" \
    -o "$TMP/voice_status.json" -w "%{http_code}" \
    "$VOICE_API/api/openbio/voice/status" 2>/dev/null || true)
  row4_out=$(python3 - "$status_code" "$TMP/voice_status.json" <<'PY'
import json
import sys

code, path = sys.argv[1:3]
expected = {
    "director", "sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc",
    "hannah-clinpharm", "anders-nonclinical", "claire-writer", "nadia-qa",
    "victor-redteam", "ectd-publisher",
}
try:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print(f"fail|status unreadable: {error}")
    raise SystemExit(0)
errors = []
if code != "200":
    errors.append(f"status HTTP {code}")
if not isinstance(data, dict):
    errors.append("status body is not an object")
    data = {}
if data.get("ok") is not True:
    errors.append(f"ok={data.get('ok')!r}")
if data.get("available") is not True:
    errors.append(f"available={data.get('available')!r}")
if data.get("tts_engine") != "piper":
    errors.append(f"tts_engine={data.get('tts_engine')!r}")
voices = data.get("voices") if isinstance(data.get("voices"), list) else []
voice_ids = {item.get("id") for item in voices if isinstance(item, dict)}
missing = sorted(expected - voice_ids)
if missing:
    errors.append("missing mapped agents: " + ", ".join(missing))
if errors:
    print("fail|" + "; ".join(errors[:5]))
else:
    print(f"ok|status ok/available/piper with all 11 mapped agents ({len(voice_ids)} total voices)")
PY
)
fi

if [ "${row4_out#ok|}" = "$row4_out" ]; then
  fail "local Piper voice check for Huddle tiles on 127.0.0.1:4444 (${row4_out#fail|})"
else
  printf '{"agentId":"sophie-reg","text":"Sophie: confirm the PIND 172578 briefing package and agency question list before the FDA Pre-IND meeting."}\n' >"$TMP/sophie_req.json"
  printf '{"agentId":"bob-biostats","text":"Bob: pre-specify the estimand and sensitivity analysis for the Phase 3 primary endpoint."}\n' >"$TMP/bob_req.json"
  sophie_code=$(curl -sS --max-time 300 --noproxy '*' -u "opencode:$PW" \
    -H "Content-Type: application/json" \
    -H "Origin: http://127.0.0.1:4444" \
    -H "X-OpenBio-Voice: 1" \
    -D "$TMP/sophie.headers" -o "$TMP/sophie.wav" -w "%{http_code}" \
    --data-binary @"$TMP/sophie_req.json" \
    "$VOICE_API/api/openbio/voice/speak" 2>"$TMP/sophie.err" || true)
  bob_code=$(curl -sS --max-time 300 --noproxy '*' -u "opencode:$PW" \
    -H "Content-Type: application/json" \
    -H "Origin: http://127.0.0.1:4444" \
    -H "X-OpenBio-Voice: 1" \
    -D "$TMP/bob.headers" -o "$TMP/bob.wav" -w "%{http_code}" \
    --data-binary @"$TMP/bob_req.json" \
    "$VOICE_API/api/openbio/voice/speak" 2>"$TMP/bob.err" || true)

  speak_reason=$(python3 - \
    "$sophie_code" "$TMP/sophie.headers" "$TMP/sophie.wav" \
    "$bob_code" "$TMP/bob.headers" "$TMP/bob.wav" <<'PY'
import hashlib
import sys
import wave

sophie_code, sophie_headers_path, sophie_wav, bob_code, bob_headers_path, bob_wav = sys.argv[1:7]
errors = []


def read_headers(path):
    headers = {}
    try:
        with open(path, encoding="latin-1") as handle:
            for line in handle:
                if ":" in line:
                    key, value = line.split(":", 1)
                    headers[key.strip().lower()] = value.strip()
    except OSError:
        pass
    return headers


def inspect(label, code, headers_path, wav_path, agent, expected_cache_ok=True):
    headers = read_headers(headers_path)
    if code != "200":
        errors.append(f"{label}: HTTP {code}")
    if "audio/wav" not in headers.get("content-type", "").lower():
        errors.append(f"{label}: content-type={headers.get('content-type')!r}")
    if headers.get("x-openbio-voice-agent") != agent:
        errors.append(f"{label}: agent header={headers.get('x-openbio-voice-agent')!r}")
    if not headers.get("x-openbio-voice-id"):
        errors.append(f"{label}: missing voice id header")
    try:
        duration = float(headers.get("x-openbio-voice-duration", "0"))
        elapsed = float(headers.get("x-openbio-voice-elapsed", "0"))
    except ValueError:
        duration = 0.0
        elapsed = 0.0
        errors.append(f"{label}: invalid duration/elapsed headers")
    if duration <= 0.5:
        errors.append(f"{label}: duration {duration:.2f}s <= 0.5s")
    if elapsed <= 0:
        errors.append(f"{label}: elapsed {elapsed:.2f}s <= 0")
    rtf = elapsed / duration if duration else 99.0
    if duration and rtf >= 0.8:
        errors.append(f"{label}: RTF {rtf:.2f} >= 0.8")
    try:
        with wave.open(wav_path, "rb") as handle:
            sample_rate = handle.getframerate()
            frames = handle.getnframes()
            data = handle.readframes(frames)
    except Exception as error:
        errors.append(f"{label}: invalid WAV ({error})")
        return None, rtf, duration
    if sample_rate != 22050:
        errors.append(f"{label}: sample rate {sample_rate} != 22050")
    if not data:
        errors.append(f"{label}: empty WAV data")
    peak = 0
    if len(data) >= 2:
        for index in range(0, min(len(data), 48000 * 2), 2):
            sample = int.from_bytes(data[index:index + 2], "little", signed=True)
            if abs(sample) > peak:
                peak = abs(sample)
    if peak < 100:
        errors.append(f"{label}: silent audio (peak={peak})")
    return hashlib.sha256(data).hexdigest(), rtf, duration


sophie_hash, sophie_rtf, sophie_dur = inspect(
    "sophie-reg", sophie_code, sophie_headers_path, sophie_wav, "sophie-reg"
)
bob_hash, bob_rtf, bob_dur = inspect(
    "bob-biostats", bob_code, bob_headers_path, bob_wav, "bob-biostats"
)
if sophie_hash and bob_hash and sophie_hash == bob_hash:
    errors.append("sophie-reg and bob-biostats WAV hashes are identical")
if errors:
    print("FAIL|" + "; ".join(errors[:6]))
else:
    print(
        f"OK|sophie-reg rtf={sophie_rtf:.2f} dur={sophie_dur:.2f}s; "
        f"bob-biostats rtf={bob_rtf:.2f} dur={bob_dur:.2f}s; distinct valid 22.05 kHz WAVs"
    )
PY
)
  tmp_left=$(find "$VOICE_TMP" -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d ' ')
  cleanup_new_workers
  if [ "${speak_reason#OK|}" != "$speak_reason" ] && [ "$tmp_left" = "0" ]; then
    pass "local Piper voice check for Huddle tiles on 127.0.0.1:4444 (${row4_out#ok|}; ${speak_reason#OK|}; voice tmp empty)"
  else
    if [ "$tmp_left" != "0" ]; then
      reason="${speak_reason}; voice tmp has $tmp_left file(s)"
    else
      reason="${speak_reason#FAIL|}"
    fi
    fail "local Piper voice check for Huddle tiles on 127.0.0.1:4444 (${reason})"
  fi
fi

# Row 5: production dist zero external URLs and clean hygiene.
row5_dist=$(python3 - "$APP/dist" <<'PY'
import os
import re
import sys

dist = sys.argv[1]
if not os.path.isdir(dist):
    print("fail|packages/app/dist is missing")
    raise SystemExit(0)
markers = {
    "openbio-huddle-view": False,
    "openbio-huddle-tile": False,
    "openbio-huddle-handsfree-btn": False,
    "openbio-huddle-interrupt-btn": False,
    "openbio-huddle-mode-select": False,
    "openbio-huddle-run-challenge-btn": False,
    "openbio-huddle-export-btn": False,
    "openbio-huddle-archived-pill": False,
    "openbio-huddle-send-agent-btn": False,
    "openbio-huddle-transcript": False,
    "openbio-huddle-actions": False,
    "Mock FDA Pre-IND Rehearsal": False,
    "Hands-Free Call": False,
}
avatar_tokens = ("gravatar", "dicebear", "ui-avatars", "pravatar", "robohash", "cloudinary", "imgur")
url_re = re.compile(r"https?://[^\s\"'<>`)]+")
img_external = re.compile(r"<img[^>]+src=[\"']https?://", re.I)
bad = []
voice_bad = []
checked = 0
for root, _, files in os.walk(dist):
    for name in files:
        if not name.endswith((".js", ".html", ".css", ".mjs")):
            continue
        path = os.path.join(root, name)
        checked += 1
        try:
            with open(path, encoding="utf-8", errors="ignore") as handle:
                text = handle.read()
        except Exception:
            continue
        for marker in markers:
            if marker in text:
                markers[marker] = True
        for match in url_re.finditer(text):
            value = match.group(0)
            lowered = value.lower()
            if "avatar" in lowered or any(token in lowered for token in avatar_tokens):
                bad.append(os.path.relpath(path, dist) + ":" + value[:80])
            window = text[max(0, match.start() - 120):match.start() + 180]
            if any(token in window for token in ("openbio/voice", "X-OpenBio-Voice", "openbio-meeting", "openbio-huddle")) and "/api/openbio/voice" not in value:
                voice_bad.append(os.path.relpath(path, dist) + ":" + value[:80])
        for match in img_external.finditer(text):
            bad.append(os.path.relpath(path, dist) + ":" + match.group(0)[:80])
missing = [name for name, found in markers.items() if not found]
if missing:
    print("fail|rebuilt dist is missing Stage 4 markers: " + ", ".join(sorted(missing)))
elif bad:
    print("fail|external avatar/image URLs in dist: " + "; ".join(bad[:3]))
elif voice_bad:
    print("fail|external URLs near voice/Huddle code: " + "; ".join(voice_bad[:3]))
else:
    print(f"ok|{checked} dist assets scanned; all Stage 4 markers present; 0 external avatar/CDN/voice/Huddle URLs")
PY
)

tmp_left=$(find "$VOICE_TMP" -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d ' ')
orphan_workers=$(extra_worker_pids)
if [ "${row5_dist#ok|}" != "$row5_dist" ] && [ "$tmp_left" = "0" ] && [ -z "$orphan_workers" ]; then
  pass "production dist zero external URLs & clean hygiene (${row5_dist#ok|}; voice tmp empty; 0 orphan workers)"
else
  reasons=""
  if [ "${row5_dist#ok|}" = "$row5_dist" ]; then reasons="${row5_dist#fail|}"; else reasons="${row5_dist#ok|}"; fi
  [ "$tmp_left" != "0" ] && reasons="$reasons; voice tmp has $tmp_left file(s)"
  [ -n "$orphan_workers" ] && reasons="$reasons; orphan workers: $orphan_workers"
  fail "production dist zero external URLs & clean hygiene (${reasons#; })"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
