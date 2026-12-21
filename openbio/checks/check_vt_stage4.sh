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

# Row 2: Team Meeting Playwright E2E.
row2_log="$TMP/row2.log"
E2E_PORT="${PLAYWRIGHT_PORT:-3000}"
if (
  cd "$APP" &&
    PLAYWRIGHT_PORT="$E2E_PORT" PLAYWRIGHT_WORKERS=1 \
      bun run test:e2e e2e/openbio/team-huddle.spec.ts
) >"$row2_log" 2>&1; then
  e2e_summary=$(grep -E '[0-9]+ passed' "$row2_log" | tail -n 1)
  pass "Team Meeting Playwright E2E: dropdown-free setup, natural CRO-call flywheel + KEEP_SILENT back-and-forth, editable action plan + edited Agent handoff, layout/caption fixes, Hands-Free VAD, Export Minutes, archived pills, 0 external requests (${e2e_summary:-passed})"
else
  fail "Team Meeting Playwright E2E: dropdown-free setup, natural CRO-call flywheel + KEEP_SILENT back-and-forth, editable action plan + edited Agent handoff, layout/caption fixes, Hands-Free VAD, Export Minutes, archived pills, 0 external requests"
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
  fail "live read-only Team Meeting discovery + wrap-up on 127.0.0.1:4096 (no healthy local backend)"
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


def envelope(topic, speaker, agent, wrap_up, question, body, round_type="kickoff", stage="discovery-specialist"):
    return "\n".join(
        [
            "[OpenBio Team Huddle]",
            "Mode: mock-fda-pre-ind",
            f"Round: {round_type}",
            f"Stage: {stage}",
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


def chair_opening_body(topic, specialists):
    return "\n".join(
        [
            "You are Elena (director) · Project Director, the Meeting Chair opening this Mock FDA Pre-IND Meeting Rehearsal.",
            "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
            "Call focus: get to know the program naturally and gather what we need for a practical first draft.",
            f"Meeting topic: {topic}",
            "Specialists joining the call: " + ", ".join(f"{name} ({agent})" for agent, name in specialists) + ".",
            "Agency focus: FDA Pre-IND alignment and briefing package questions.",
            "Open the call warmly in 2–3 natural spoken sentences with zero preamble boilerplate. Thank the user for setting up the call, name the teammates joining, invite a brief overview of what they are working on and hoping to achieve, and finish with NEXT_SPEAKER: none.",
        ]
    )


def chair_routing_body(topic, user_message, prior, facts, open_questions, beat_count):
    lines = [
        "You are Elena (director) · Project Director, the Meeting Chair routing this Mock FDA Pre-IND Meeting Rehearsal (Round 1 · Kickoff Discovery).",
        "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
        f"Meeting topic: {topic}",
        "Agency focus: FDA Pre-IND alignment and briefing package questions.",
        f"Latest answer from the user: {user_message}",
    ]
    if prior:
        lines.append("Prior huddle turns (build on these without repeating them):")
        for speaker_name, agent_id, reply_text in prior:
            lines.append(f"- {speaker_name} ({agent_id}): {reply_text}")
    if facts:
        lines.append("Already confirmed facts and decisions:")
        for fact in facts:
            lines.append(f"- {fact}")
    if open_questions:
        lines.append("Known open questions:")
        for question in open_questions:
            lines.append(f"- {question}")
    lines.append(f"Discovery beat count so far: {beat_count}.")
    lines.append(
        "React warmly in 1 natural spoken sentence (max ~25 words), extract newly confirmed facts as trailing FACT: lines and open threads as OPEN: lines, and choose at most one specialist with NEXT_SPEAKER: <single_id> or NEXT_SPEAKER: none. You may add KEEP_SILENT: true during specialist back-and-forth. When ready for wrap-up use NEXT_SPEAKER: none and READY_FOR_WRAPUP: true."
    )
    return "\n".join(lines)


def discovery_specialist_body(speaker, agent, lens, topic, user_message, prior, facts):
    lines = [
        f"You are {speaker} ({agent}) · {lens[1]}, a senior peer specialist on this Mock FDA Pre-IND Meeting Rehearsal.",
        "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
        f"Your discipline lens: {lens[0]}.",
        f"Meeting topic: {topic}",
        "Agency focus: FDA Pre-IND alignment and briefing package questions.",
        f"Latest user message / focus: {user_message}",
    ]
    if prior:
        lines.append("Prior huddle turns (build on these without repeating them):")
        for speaker_name, agent_id, reply_text in prior:
            lines.append(f"- {speaker_name} ({agent_id}): {reply_text}")
    if facts:
        lines.append("Facts and decisions already uncovered:")
        for fact in facts:
            lines.append(f"- {fact}")
    lines.append(
        "Act like a warm, experienced regulatory peer. Speak in 1–2 short, natural spoken sentences (max ~45 words). Directly respond to what the user just said or asked, then ask at most ONE single, clear, conversational follow-up question in your discipline. Do NOT dump a full plan or multi-bullet essay during the call."
    )
    return "\n".join(lines)


def wrapup_plan_body(topic, prior, facts, open_questions):
    lines = [
        "You are Elena (director) · Project Director, the Meeting Chair closing this Mock FDA Pre-IND Meeting Rehearsal and producing the written actions for review.",
        "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
        f"Meeting topic: {topic}",
        "Agency focus: FDA Pre-IND alignment and briefing package questions.",
    ]
    if prior:
        lines.append("Prior huddle turns (build on these without repeating them):")
        for speaker_name, agent_id, reply_text in prior:
            lines.append(f"- {speaker_name} ({agent_id}): {reply_text}")
    if facts:
        lines.append("Facts and decisions uncovered during the call:")
        for fact in facts:
            lines.append(f"- {fact}")
    if open_questions:
        lines.append("Open unknowns still to resolve:")
        for question in open_questions:
            lines.append(f"- {question}")
    lines.extend(
        [
            "Begin with a crisp 2-sentence spoken closing summary in plain spoken English, then produce these four clearly labeled Markdown sections:",
            "1. **Meeting Summary & Confirmed Facts**",
            "2. **Proposed Action Plan (for Agent Mode)** — concrete focused steps for the next draft.",
            "3. **Specialist Action Items** — include at least one specialist-tagged action item for sophie-reg and one for bob-biostats as single-line bullets in this exact format:",
            "- **[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task or suggested prompt>",
            "4. **Suggested Next Call Checkpoints** — 2–3 specific checkpoints for the next call.",
            "Sort action items High → Medium → Low (High first, then Medium, then Low) and do not use long tables or preamble boilerplate.",
            "Use only valid OpenBio Virtual Team specialist IDs: " + ", ".join(sorted(valid_agents)) + ".",
        ]
    )
    return "\n".join(lines)


def extract_next_speaker(reply, allowed):
    for line in reversed(reply.splitlines()):
        match = re.match(r"^\s*(?:[-*•]\s*)?\*{0,2}NEXT_SPEAKER\s*:\s*\*{0,2}\s*(.*?)\s*$", line, re.I)
        if not match:
            continue
        value = match.group(1).replace("*", "").strip().lower()
        if value == "none":
            return None
        for token in re.split(r"[^a-z0-9-]+", value):
            if token in allowed:
                return token
        return None
    return None


def parse_list_directives(reply, prefix):
    items = []
    pattern = re.compile(rf"^\s*(?:[-*•]\s*)?\*{{0,2}}{prefix}\s*:\s*\*{{0,2}}\s*(.+?)\s*$", re.I)
    for line in reply.splitlines():
        match = pattern.match(line)
        if match:
            value = match.group(1).replace("*", "").strip()
            if value:
                items.append(value)
    return items


topic = "VT4.4 Live Elena-Chaired Mock FDA Pre-IND Check"
user_question = (
    "We have a Phase 1/2 PIND 172578 program with existing Phase 1 data and preliminary Module 3 CMC "
    "data; we need a focused FDA Pre-IND briefing package."
)
specialist_names = [
    ("sophie-reg", "Sophie"),
    ("jenny-md", "Jenny"),
    ("bob-biostats", "Bob"),
    ("marcus-cmc", "Marcus"),
]
lenses = {
    "sophie-reg": ("Regulatory pathway and agency questions", "Regulatory Affairs"),
    "jenny-md": ("Clinical endpoints and safety", "Clinical & Medical Reviewer"),
    "bob-biostats": ("Biostatistics power and estimands", "Biostatistician"),
    "marcus-cmc": ("CMC Module 3 and OPQ", "CMC Expert"),
}
allowed_speakers = {agent for agent, _ in specialist_names}

baseline_sessions = session_ids()
baseline_files = workspace_snapshot()
session_id = None
outcome = "ok|never finished"
try:
    code, created = request(
        "POST",
        "/session" + query,
        {"title": "VT4.4 live Elena-chaired Mock FDA Pre-IND check", "agent": "plan"},
        timeout=20,
    )
    if code != 200 or not isinstance(created, dict) or not created.get("id"):
        outcome = f"fail|session create HTTP {code}: {str(created)[:200]}"
    else:
        session_id = created["id"]
        with open(session_file, "w", encoding="utf-8") as handle:
            handle.write(session_id)

        def send_turn(agent, speaker, stage, question_text, prompt, wrap_up=False):
            code, response = request(
                "POST",
                f"/session/{session_id}/message" + query,
                {"agent": agent, "parts": [{"type": "text", "text": prompt}]},
                timeout=300,
            )
            if code != 200:
                return None, f"{agent} prompt HTTP {code}: {str(response)[:200]}"
            code, messages = request("GET", f"/session/{session_id}/message" + query, timeout=30)
            if code != 200 or not isinstance(messages, list):
                return None, f"unreadable messages after {agent} HTTP {code}"
            reply = last_assistant_text(messages)
            if not reply:
                return None, f"{agent} returned an empty reply"
            return reply, None

        facts = [
            "Phase 1/2 PIND 172578 program",
            "Existing Phase 1 data and preliminary Module 3 CMC data",
        ]
        open_questions = ["Primary endpoint and clinical endpoint alignment for the pre-IND briefing"]
        prior = []

        opening_prompt = envelope(
            topic,
            "Elena",
            "director",
            False,
            topic,
            chair_opening_body(topic, specialist_names),
            round_type="kickoff",
            stage="chair-opening",
        )
        opening, failure = send_turn("director", "Elena", "chair-opening", topic, opening_prompt)
        if failure:
            outcome = f"fail|{failure}"
        else:
            prior.append(("Elena", "director", opening))
            routing_prompt = envelope(
                topic,
                "Elena",
                "director",
                False,
                user_question,
                chair_routing_body(topic, user_question, prior, facts, open_questions, 1),
                round_type="kickoff",
                stage="chair-routing",
            )
            routing, failure = send_turn("director", "Elena", "chair-routing", user_question, routing_prompt)
            if failure:
                outcome = f"fail|{failure}"
            else:
                prior.append(("You", "user", user_question))
                prior.append(("Elena", "director", routing))
                facts.extend(parse_list_directives(routing, "FACT"))
                open_questions.extend(parse_list_directives(routing, "OPEN"))
                next_agent = extract_next_speaker(routing, allowed_speakers) or "sophie-reg"
                speaker = dict(specialist_names).get(next_agent, "Specialist")
                lens = lenses.get(next_agent, ("Project-wide regulatory synthesis", "Virtual Team Specialist"))
                specialist_prompt = envelope(
                    topic,
                    speaker,
                    next_agent,
                    False,
                    user_question,
                    discovery_specialist_body(speaker, next_agent, lens, topic, user_question, prior, facts),
                    round_type="kickoff",
                    stage="discovery-specialist",
                )
                specialist_reply, failure = send_turn(
                    next_agent, speaker, "discovery-specialist", user_question, specialist_prompt
                )
                if failure:
                    outcome = f"fail|{failure}"
                else:
                    prior.append((speaker, next_agent, specialist_reply))
                    last_user = user_question
                    wrapup_prompt = envelope(
                        topic,
                        "Elena",
                        "director",
                        True,
                        last_user,
                        wrapup_plan_body(topic, prior, facts, open_questions),
                        round_type="kickoff",
                        stage="wrap-up",
                    )
                    wrap_reply, failure = send_turn("director", "Elena", "wrap-up", last_user, wrapup_prompt, True)
                    if failure:
                        outcome = f"fail|{failure}"
                    else:
                        code, messages = request("GET", f"/session/{session_id}/message" + query, timeout=30)
                        messages = messages if isinstance(messages, list) else []
                        assistant_errors, executed_forbidden = scan_messages(messages)
                        items3 = parse_actions(wrap_reply)
                        agents3 = {agent for agent, _, _ in items3}
                        priorities3 = [rank[priority] for _, priority, _ in items3]
                        after_files = workspace_snapshot()
                        new_files = sorted(set(after_files) - set(baseline_files))
                        changed_files = sorted(
                            path
                            for path in set(after_files) & set(baseline_files)
                            if after_files[path] != baseline_files[path]
                        )
                        if assistant_errors:
                            outcome = "fail|assistant error: " + assistant_errors[0]
                        elif executed_forbidden:
                            outcome = "fail|forbidden tool executed: " + ", ".join(executed_forbidden)
                        elif new_files or changed_files:
                            outcome = "fail|workspace changed: " + ", ".join((new_files + changed_files)[:5])
                        elif not {"sophie-reg", "bob-biostats"}.issubset(agents3):
                            outcome = f"fail|Elena wrap-up missing specialist tags, got {sorted(agents3)}"
                        elif priorities3 != sorted(priorities3):
                            outcome = (
                                "fail|Elena wrap-up is not prioritized High→Medium→Low: "
                                f"{[p for _, p, _ in items3]}"
                            )
                        else:
                            outcome = (
                                "ok|live Elena chair opening + routing + "
                                f"{next_agent} discovery + wrap-up succeeded; "
                                f"Elena action tags={sorted(agents3)}; workspace unchanged"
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
    pass "live read-only Team Meeting discovery + wrap-up on 127.0.0.1:4096 (${row3_out#ok|})"
  else
    fail "live read-only Team Meeting discovery + wrap-up on 127.0.0.1:4096 (${row3_out#fail|})"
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
    "openbio-meeting-agenda-input": False,
    "openbio-meeting-plan-editor": False,
    "openbio-huddle-caption": False,
    "openbio-huddle-facts": False,
    "openbio-huddle-wrapup-btn": False,
    "openbio-huddle-send-plan-btn": False,
    "openbio-huddle-export-btn": False,
    "openbio-huddle-archived-pill": False,
    "openbio-huddle-send-agent-btn": False,
    "openbio-huddle-transcript": False,
    "openbio-huddle-actions": False,
    "Team Meeting": False,
    "Start Team Meeting": False,
    "Leave Meeting": False,
    "Meeting Chair": False,
    "Written Action Plan (edit before approving)": False,
    "Approve & Send to Agent": False,
    "Mock FDA Pre-IND Rehearsal": False,
    "Hands-Free Call": False,
    "data-avatar-mode": False,
    "data-portrait-mode": False,
}
avatar_tokens = ("gravatar", "dicebear", "ui-avatars", "pravatar", "robohash", "cloudinary", "imgur")
url_re = re.compile(r"https?://[^\s\"'<>`)]+")
img_external = re.compile(r"<img[^>]+src=[\"']https?://", re.I)
bad = []
voice_bad = []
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
elif len(portrait_files) < 10:
    print(f"fail|expected 10 bundled local .webp portraits in dist, found {len(portrait_files)}")
elif bad:
    print("fail|external avatar/image URLs in dist: " + "; ".join(bad[:3]))
elif voice_bad:
    print("fail|external URLs near voice/Huddle code: " + "; ".join(voice_bad[:3]))
else:
    total_kb = sum(os.path.getsize(path) for path in portrait_files) / 1024
    print(f"ok|{checked} dist assets scanned; {len(portrait_files)} bundled local .webp portraits ({total_kb:.1f} KB); all Stage 4 markers present; 0 external avatar/CDN/voice/Huddle URLs")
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
