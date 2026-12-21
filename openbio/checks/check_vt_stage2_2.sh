#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
VOICE="$REPO/openbio/voice"
VENV_PY="$VOICE/.venv/bin/python"
ENGINE="$VOICE/engine.py"
VOICE_TMP="$VOICE/tmp"
WS="$HOME/Projects/openbio-workspace"
PW_FILE="$WS/.openbio-password"
API="http://127.0.0.1:4444"

VT_IDS='["director","sophie-reg","jenny-md","bob-biostats","marcus-cmc","hannah-clinpharm","anders-nonclinical","claire-writer","nadia-qa","victor-redteam","ectd-publisher"]'
REGISTRY_IDS='["director","sophie-reg","jenny-md","bob-biostats","marcus-cmc","hannah-clinpharm","anders-nonclinical","claire-writer","nadia-qa","victor-redteam","ectd-publisher","chat"]'
RUN_NONCE="$(date +%s%N)"
SPEECH_TEXT="The regulatory strategy for the clinical protocol requires a robust biostatistical analysis plan. Check nonce ${RUN_NONCE}."

mkdir -p "$WS"
if [ ! -f "$PW_FILE" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$PW_FILE"
fi
PW=$(cat "$PW_FILE" 2>/dev/null || echo "")

TMP="$(mktemp -d "${TMPDIR:-/tmp}/vt2_2-check.XXXXXX")"
SERVER_PID=""
SERVER_STARTED=0

list_worker_pids() {
  pgrep -f "openbio/voice/engine.py serve-stdio" 2>/dev/null | sort -n | tr '\n' ' ' || true
}

BASELINE_WORKERS="$(list_worker_pids)"

cleanup() {
  if [ "$SERVER_STARTED" -eq 1 ] && [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$SERVER_PID" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -9 "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_STARTED=0
  fi
  for pid in $(list_worker_pids); do
    case " ${BASELINE_WORKERS} " in
      *" ${pid} "*) ;;
      *) kill "$pid" 2>/dev/null || true ;;
    esac
  done
  find "$VOICE_TMP" -maxdepth 1 -type f \( -name 'tts-*' -o -name 'stt-*' \) -delete 2>/dev/null || true
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

post_speak() {
  local req_file="$1" out_file="$2" headers_file="$3"
  curl -sS --max-time 300 --noproxy '*' -u "opencode:$PW" \
    -H "Content-Type: application/json" \
    -H "Origin: http://127.0.0.1:4444" \
    -H "X-OpenBio-Voice: 1" \
    -D "$headers_file" -o "$out_file" -w "%{http_code}" \
    --data-binary @"$req_file" \
    "$API/api/openbio/voice/speak"
}

post_transcribe() {
  local file="$1" mime="$2" filename="$3" out_file="$4" headers_file="$5"
  curl -sS --max-time 300 --noproxy '*' -u "opencode:$PW" \
    -H "Origin: http://127.0.0.1:4444" \
    -H "X-OpenBio-Voice: 1" \
    -D "$headers_file" -o "$out_file" -w "%{http_code}" \
    -F "file=@$file;type=$mime;filename=$filename" \
    "$API/api/openbio/voice/transcribe"
}

# Decide whether to use an already-updated server on 4444 or start the repo server.
root_probe_code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
  -o /dev/null -w "%{http_code}" "$API/" 2>/dev/null || true)

if [ "$root_probe_code" != "000" ]; then
  probe_code=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" \
    -o "$TMP/probe_status.json" -w "%{http_code}" "$API/api/openbio/voice/status" 2>/dev/null || true)
  probe_ok=0
  if [ "$probe_code" = "200" ]; then
    probe_ok=$(python3 - "$TMP/probe_status.json" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception:
    print("0")
    raise SystemExit(0)
print("1" if isinstance(data, dict) and isinstance(data.get("voices"), list) else "0")
PY
    )
  fi
  if [ "$probe_ok" != "1" ]; then
    fail "port 4444 already serves an OpenBio server without the updated /api/openbio/voice/status route (HTTP ${probe_code:-000}); restart that pre-existing server before running this check (the check script does not restart servers it did not start)"
    printf 'OVERALL: FAIL\n'
    exit 1
  fi
  echo "INFO  using already-running updated OpenBio server on http://127.0.0.1:4444"
else
  echo "INFO  port 4444 is free; starting $REPO/openbio/serve.ts for the check"
  (
    cd "$REPO" && exec env \
      -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
      -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy \
      HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 \
      bun run "$REPO/openbio/serve.ts"
  ) >"$TMP/serve.log" 2>&1 &
  SERVER_PID=$!
  SERVER_STARTED=1

  server_up=0
  for _ in $(seq 1 80); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
    code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
      -o /dev/null -w "%{http_code}" "$API/" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      server_up=1
      break
    fi
    sleep 0.25
  done
  if [ "$server_up" -ne 1 ]; then
    fail "started openbio/serve.ts on 127.0.0.1:4444 (server did not become ready; $(tail -n 2 "$TMP/serve.log" 2>/dev/null | tr '\n' ' '))"
    printf 'OVERALL: FAIL\n'
    exit 1
  fi
fi

# Row 1: static UI unaffected.
code=$(curl -s --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -o "$TMP/root.html" -w "%{http_code}" "$API/" 2>/dev/null || true)
if [ "$code" = "200" ] && [ -s "$TMP/root.html" ] && grep -qiE '<!doctype|<html' "$TMP/root.html"; then
  pass "static UI unaffected: GET / returns 200 with local HTML UI"
else
  fail "static UI unaffected: GET / returns 200 with local HTML UI (HTTP ${code:-000})"
fi

# Row 2: voice status route.
code=$(curl -s --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -o "$TMP/status.json" -w "%{http_code}" "$API/api/openbio/voice/status" 2>/dev/null || true)
row2_reason=$(python3 - "$TMP/status.json" "$code" "$REGISTRY_IDS" <<'PY'
import json
import sys

status_path, code, vt_ids_json = sys.argv[1:4]
expected_ids = json.loads(vt_ids_json)
if code != "200":
    print(f"HTTP {code}")
    raise SystemExit(0)
try:
    with open(status_path, encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print(f"invalid JSON: {error}")
    raise SystemExit(0)

errors = []
if data.get("ok") is not True:
    errors.append(f"ok={data.get('ok')!r}")
if data.get("available") is not True:
    errors.append(f"available={data.get('available')!r}")
if data.get("stt_ready") is not True or data.get("tts_ready") is not True:
    errors.append(f"ready stt={data.get('stt_ready')!r} tts={data.get('tts_ready')!r}")
if data.get("tts_engine") != "piper":
    errors.append(f"tts_engine={data.get('tts_engine')!r}, expected piper")
if data.get("max_upload_bytes") != 150 * 1024 * 1024:
    errors.append(f"max_upload_bytes={data.get('max_upload_bytes')!r}")
if data.get("max_speak_chars") != 4000:
    errors.append(f"max_speak_chars={data.get('max_speak_chars')!r}")

voices = data.get("voices")
if not isinstance(voices, list):
    errors.append("voices is not a list")
    voices = []
ids = []
voice_ids = []
for entry in voices:
    if not isinstance(entry, dict):
        errors.append("voice entry is not an object")
        continue
    for field in ("id", "voice", "lang", "label"):
        if not isinstance(entry.get(field), str) or not entry.get(field):
            errors.append(f"voice entry missing {field}")
    if isinstance(entry.get("id"), str):
        ids.append(entry["id"])
    if isinstance(entry.get("voice"), str):
        voice_ids.append(entry["voice"])
if len(voices) != 12 or sorted(ids) != sorted(expected_ids):
    errors.append(f"voices count/IDs mismatch: {len(voices)} {sorted(ids)}")
if len(set(voice_ids)) != 12:
    errors.append(f"expected 12 unique voices (11 agents + chat), got {len(set(voice_ids))}")

print("; ".join(errors[:6]) if errors else "ok")
PY
)
if [ "$row2_reason" = "ok" ]; then
  pass "voice status route: GET /api/openbio/voice/status returns 200 with ok/available/ready true, tts_engine=piper, limits, and all 11 mapped agents + chat"
else
  fail "voice status route: GET /api/openbio/voice/status returns 200 with ok/available/ready true, tts_engine=piper, limits, and all 11 mapped agents + chat (${row2_reason:-no result})"
fi

# Row 3: same-origin / CSRF guard.
python3 - "$TMP/guard_req.json" <<'PY'
import json
import sys

with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump({"agentId": "director", "text": "The clinical protocol is ready for review."}, handle)
PY

evil_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" \
  -H "Origin: https://evil.example" \
  -H "X-OpenBio-Voice: 1" \
  -o "$TMP/guard_evil.json" -w "%{http_code}" \
  --data-binary @"$TMP/guard_req.json" \
  "$API/api/openbio/voice/speak" 2>/dev/null || true)

missing_header_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:4444" \
  -o "$TMP/guard_missing.json" -w "%{http_code}" \
  --data-binary @"$TMP/guard_req.json" \
  "$API/api/openbio/voice/speak" 2>/dev/null || true)

if [ "$evil_code" = "403" ] && [ "$missing_header_code" = "403" ]; then
  pass "same-origin/CSRF guard: evil Origin and missing X-OpenBio-Voice: 1 are both rejected with 403"
else
  fail "same-origin/CSRF guard: evil Origin and missing X-OpenBio-Voice: 1 are both rejected with 403 (evil=${evil_code:-none}, missing_header=${missing_header_code:-none})"
fi

# Row 4: offline TTS + distinct voices + replay cache.
python3 - "$TMP/director_req.json" "director" "$SPEECH_TEXT" <<'PY'
import json
import sys

with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump({"agentId": sys.argv[2], "text": sys.argv[3]}, handle)
PY
python3 - "$TMP/sophie_req.json" "sophie-reg" "$SPEECH_TEXT" <<'PY'
import json
import sys

with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump({"agentId": sys.argv[2], "text": sys.argv[3]}, handle)
PY

director_code=$(post_speak "$TMP/director_req.json" "$TMP/director.wav" "$TMP/director.headers" 2>"$TMP/director.err" || true)
sophie_code=$(post_speak "$TMP/sophie_req.json" "$TMP/sophie.wav" "$TMP/sophie.headers" 2>"$TMP/sophie.err" || true)

replay_meta=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:4444" \
  -H "X-OpenBio-Voice: 1" \
  -D "$TMP/director_replay.headers" -o "$TMP/director_replay.wav" \
  -w "%{http_code} %{time_total}" \
  --data-binary @"$TMP/director_req.json" \
  "$API/api/openbio/voice/speak" 2>/dev/null || echo "000 9.999")
replay_code="${replay_meta%% *}"
replay_time="${replay_meta#* }"

row4_reason=$("$VENV_PY" - \
  "$TMP/director.wav" "$TMP/director.headers" "$director_code" \
  "$TMP/sophie.wav" "$TMP/sophie.headers" "$sophie_code" \
  "$TMP/director_replay.wav" "$TMP/director_replay.headers" "$replay_code" "$replay_time" <<'PY'
import hashlib
import sys
import wave

(
    director_wav,
    director_headers_path,
    director_code,
    sophie_wav,
    sophie_headers_path,
    sophie_code,
    replay_wav,
    replay_headers_path,
    replay_code,
    replay_time,
) = sys.argv[1:11]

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

def inspect_wav(path, label):
    try:
        with wave.open(path, "rb") as wav:
            sample_rate = wav.getframerate()
            frames = wav.getnframes()
            data = wav.readframes(frames)
    except Exception as error:
        errors.append(f"{label}: invalid WAV ({error})")
        return None, 0.0
    duration = frames / float(sample_rate) if sample_rate else 0.0
    if sample_rate != 22050:
        errors.append(f"{label}: sample rate {sample_rate} != 22050")
    if duration <= 1.0:
        errors.append(f"{label}: duration {duration:.2f}s <= 1s")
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
    return hashlib.sha256(data).hexdigest(), duration

def parse_num(headers, key, label):
    raw = headers.get(key)
    try:
        value = float(raw)
    except (TypeError, ValueError):
        errors.append(f"{label}: missing/invalid {key}")
        return 0.0
    if value <= 0:
        errors.append(f"{label}: {key} must be > 0")
    return value

def validate_headers(headers, label, code, expected_agent, expected_voice, expected_cache):
    if code != "200":
        errors.append(f"{label}: HTTP {code}")
    content_type = headers.get("content-type", "").lower()
    if "audio/wav" not in content_type:
        errors.append(f"{label}: content-type={content_type!r}")
    if "no-store" not in headers.get("cache-control", "").lower():
        errors.append(f"{label}: Cache-Control missing no-store")
    if headers.get("x-openbio-voice-agent") != expected_agent:
        errors.append(f"{label}: agent header={headers.get('x-openbio-voice-agent')!r}")
    if headers.get("x-openbio-voice-id") != expected_voice:
        errors.append(f"{label}: id header={headers.get('x-openbio-voice-id')!r}")
    if headers.get("x-openbio-voice-cache") != expected_cache:
        errors.append(f"{label}: cache header={headers.get('x-openbio-voice-cache')!r}")
    duration = parse_num(headers, "x-openbio-voice-duration", label)
    elapsed = parse_num(headers, "x-openbio-voice-elapsed", label)
    return duration, elapsed

director_headers = read_headers(director_headers_path)
sophie_headers = read_headers(sophie_headers_path)
replay_headers = read_headers(replay_headers_path)

dir_duration, dir_elapsed = validate_headers(
    director_headers, "director", director_code, "director", "en_US-lessac-medium", "miss"
)
sophie_duration, sophie_elapsed = validate_headers(
    sophie_headers, "sophie-reg", sophie_code, "sophie-reg", "en_GB-alba-medium", "miss"
)
validate_headers(
    replay_headers, "director-replay", replay_code, "director", "en_US-lessac-medium", "hit"
)
for label, elapsed, duration in (
    ("director", dir_elapsed, dir_duration),
    ("sophie-reg", sophie_elapsed, sophie_duration),
):
    if duration > 0:
        rtf = elapsed / duration
        if rtf >= 0.8:
            errors.append(f"{label}: RTF {rtf:.2f} >= 0.8 (expected faster-than-real-time Piper)")

dir_hash, dir_wav_duration = inspect_wav(director_wav, "director")
sophie_hash, sophie_wav_duration = inspect_wav(sophie_wav, "sophie-reg")
replay_hash, _ = inspect_wav(replay_wav, "director-replay")

if dir_hash and sophie_hash and dir_hash == sophie_hash:
    errors.append("director and sophie-reg WAV hashes are identical")
if dir_hash and replay_hash and dir_hash != replay_hash:
    errors.append("replay WAV bytes differ from original director WAV")
try:
    replay_seconds = float(replay_time)
except ValueError:
    replay_seconds = 999.0
    errors.append(f"invalid replay curl time {replay_time!r}")
if replay_seconds >= 0.2:
    errors.append(f"replay took {replay_seconds:.3f}s (expected < 0.2s)")

if errors:
    print("FAIL|" + "; ".join(errors[:6]))
else:
    print(
        "OK|Piper director=en_US-lessac-medium elapsed=%ss rtf=%.2f dur=%.2fs; sophie-reg=en_GB-alba-medium elapsed=%ss rtf=%.2f dur=%.2fs; distinct 22.05 kHz WAV hashes; replay cache=hit in %.1fms with identical bytes"
        % (
            dir_elapsed,
            dir_elapsed / dir_duration if dir_duration else 0.0,
            dir_wav_duration,
            sophie_elapsed,
            sophie_elapsed / sophie_duration if sophie_duration else 0.0,
            sophie_wav_duration,
            replay_seconds * 1000.0,
        )
    )
PY
)
if [ "${row4_reason#OK|}" != "$row4_reason" ]; then
  pass "offline Piper TTS + distinct voices + replay cache: director and sophie-reg return different 22.05 kHz audio/wav on miss with RTF < 0.8; exact replay is identical with cache=hit <200ms (${row4_reason#OK|})"
else
  fail "offline Piper TTS + distinct voices + replay cache: director and sophie-reg return different 22.05 kHz audio/wav on miss with RTF < 0.8; exact replay is identical with cache=hit <200ms (${row4_reason#FAIL|})"
fi

# Row 5: offline STT via HTTP for WAV and Zoom-style M4A.
row5_wav_reason="FAIL|director.wav was not generated by row 4"
row5_m4a_reason="FAIL|M4A was not generated"
if [ -s "$TMP/director.wav" ]; then
  wav_code=$(post_transcribe "$TMP/director.wav" "audio/wav" "director.wav" "$TMP/stt_wav.json" "$TMP/stt_wav.headers" 2>"$TMP/stt_wav.err" || true)

  if "$VENV_PY" - "$TMP/director.wav" "$TMP/director.m4a" >"$TMP/transcode.log" 2>"$TMP/transcode.err" <<'PY'
import sys

import av

src, dst = sys.argv[1:3]
input_container = av.open(src)
output_container = av.open(dst, "w")
stream = output_container.add_stream("aac", rate=24000)
stream.layout = "mono"
resampler = av.audio.resampler.AudioResampler(format="fltp", layout="mono", rate=24000)
for frame in input_container.decode(audio=0):
    for resampled in resampler.resample(frame):
        resampled.pts = None
        for packet in stream.encode(resampled):
            output_container.mux(packet)
for packet in stream.encode(None):
    output_container.mux(packet)
output_container.close()
input_container.close()
PY
  then
    row5_m4a_reason=""
    m4a_code=$(post_transcribe "$TMP/director.m4a" "audio/mp4" "director.m4a" "$TMP/stt_m4a.json" "$TMP/stt_m4a.headers" 2>"$TMP/stt_m4a.err" || true)
  else
    m4a_code="000"
    row5_m4a_reason="FAIL|PyAV M4A transcode failed: $(tail -n 1 "$TMP/transcode.err" 2>/dev/null)"
  fi

  row5_combined=$("$VENV_PY" - \
    "$TMP/stt_wav.json" "$TMP/stt_wav.headers" "$wav_code" \
    "$TMP/stt_m4a.json" "$TMP/stt_m4a.headers" "$m4a_code" \
    "$row5_m4a_reason" <<'PY'
import json
import sys

wav_json, wav_headers_path, wav_code, m4a_json, m4a_headers_path, m4a_code, m4a_pre_error = sys.argv[1:8]
errors = []
results = {}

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

def validate(label, json_path, headers_path, code, pre_error=""):
    if pre_error and pre_error.startswith("FAIL|"):
        errors.append(f"{label}: {pre_error[len('FAIL|'):]}")
    if code != "200":
        errors.append(f"{label}: HTTP {code}")
        return
    headers = read_headers(headers_path)
    if "no-store" not in headers.get("cache-control", "").lower():
        errors.append(f"{label}: Cache-Control missing no-store")
    try:
        with open(json_path, encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception as error:
        errors.append(f"{label}: invalid JSON ({error})")
        return
    if data.get("ok") is not True:
        errors.append(f"{label}: ok={data.get('ok')!r} error={data.get('error')!r}")
    text = str(data.get("text") or "")
    lowered = text.lower()
    for word in ("regulatory", "clinical", "protocol"):
        if word not in lowered:
            errors.append(f"{label}: missing keyword '{word}'")
    for key in ("duration_sec", "elapsed_sec", "rtf"):
        value = data.get(key)
        if not isinstance(value, (int, float)) or value <= 0:
            errors.append(f"{label}: invalid {key}={value!r}")
    if not isinstance(data.get("segments"), list) or not data.get("segments"):
        errors.append(f"{label}: segments missing/empty")
    results[label] = data

validate("wav", wav_json, wav_headers_path, wav_code)
validate("m4a", m4a_json, m4a_headers_path, m4a_code, m4a_pre_error)

if errors:
    print("FAIL|" + "; ".join(errors[:6]))
else:
    wav = results["wav"]
    m4a = results["m4a"]
    print(
        "OK|wav elapsed=%ss rtf=%s dur=%ss; m4a elapsed=%ss rtf=%s dur=%ss; text=%r"
        % (
            wav.get("elapsed_sec"),
            wav.get("rtf"),
            wav.get("duration_sec"),
            m4a.get("elapsed_sec"),
            m4a.get("rtf"),
            m4a.get("duration_sec"),
            str(m4a.get("text") or "")[:140],
        )
    )
PY
)
  if [ "${row5_combined#OK|}" != "$row5_combined" ]; then
    pass "offline STT via HTTP: multipart WAV and Zoom-style M4A both recover regulatory/clinical/protocol (${row5_combined#OK|})"
  else
    fail "offline STT via HTTP: multipart WAV and Zoom-style M4A both recover regulatory/clinical/protocol (${row5_combined#FAIL|})"
  fi
else
  fail "offline STT via HTTP: multipart WAV and Zoom-style M4A both recover regulatory/clinical/protocol (${row5_wav_reason#FAIL|})"
fi

# Row 6: input validation and upload size guard.
python3 - "$TMP/empty_speak_req.json" <<'PY'
import json
import sys

with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump({"agentId": "director", "text": ""}, handle)
PY
empty_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" \
  -H "Origin: http://127.0.0.1:4444" \
  -H "X-OpenBio-Voice: 1" \
  -o "$TMP/empty_speak.json" -w "%{http_code}" \
  --data-binary @"$TMP/empty_speak_req.json" \
  "$API/api/openbio/voice/speak" 2>/dev/null || true)

invalid_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: text/plain" \
  -H "Origin: http://127.0.0.1:4444" \
  -H "X-OpenBio-Voice: 1" \
  -o "$TMP/invalid_audio.json" -w "%{http_code}" \
  --data-binary "not audio" \
  "$API/api/openbio/voice/transcribe" 2>/dev/null || true)

oversize_code=$(python3 - "$PW" <<'PY'
import base64
import http.client
import sys

password = sys.argv[1]
auth = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
conn = http.client.HTTPConnection("127.0.0.1", 4444, timeout=20)
try:
    conn.putrequest("POST", "/api/openbio/voice/transcribe")
    conn.putheader("Host", "127.0.0.1:4444")
    conn.putheader("Authorization", auth)
    conn.putheader("Origin", "http://127.0.0.1:4444")
    conn.putheader("X-OpenBio-Voice", "1")
    conn.putheader("Content-Type", "audio/wav")
    conn.putheader("Content-Length", str(150 * 1024 * 1024 + 1))
    conn.endheaders()
    response = conn.getresponse()
    print(response.status)
finally:
    conn.close()
PY
)
if [ "$empty_code" = "400" ] && [ "$invalid_code" = "400" ] && [ "$oversize_code" = "413" ]; then
  pass "input validation & upload size guard: empty speak text=400, invalid audio type=400, oversized Content-Length=413"
else
  fail "input validation & upload size guard: empty speak text=400, invalid audio type=400, oversized Content-Length=413 (empty=${empty_code:-none}, invalid=${invalid_code:-none}, oversize=${oversize_code:-none})"
fi

# Row 7: zero leftover confidential temp files in openbio/voice/tmp/.
leftover_files=""
if [ -d "$VOICE_TMP" ]; then
  leftover_files=$(find "$VOICE_TMP" -maxdepth 2 -type f 2>/dev/null | sort | tr '\n' ' ')
fi
if [ -z "$leftover_files" ]; then
  pass "confidential temp files: openbio/voice/tmp/ contains 0 leftover audio files after all calls"
else
  fail "confidential temp files: openbio/voice/tmp/ contains 0 leftover audio files after all calls (found: $leftover_files)"
fi

# Row 8: clean worker shutdown (if script-started) and repo isolation.
worker_shutdown_reason="skipped (using already-running server)"
shutdown_ok=1
if [ "$SERVER_STARTED" -eq 1 ]; then
  forced_stop=0
  kill "$SERVER_PID" 2>/dev/null || true
  for _ in $(seq 1 60); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    forced_stop=1
    kill -9 "$SERVER_PID" 2>/dev/null || true
  fi
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=""
  SERVER_STARTED=0
  sleep 0.2

  orphan_pids=""
  for pid in $(list_worker_pids); do
    case " ${BASELINE_WORKERS} " in
      *" ${pid} "*) ;;
      *) orphan_pids="$orphan_pids $pid" ;;
    esac
  done
  orphan_pids="$(echo "$orphan_pids" | sed 's/^ *//')"
  if [ "$forced_stop" -eq 1 ]; then
    shutdown_ok=0
    worker_shutdown_reason="server required SIGKILL"
  elif [ -n "$orphan_pids" ]; then
    shutdown_ok=0
    worker_shutdown_reason="orphan engine.py serve-stdio pid(s): $orphan_pids"
  else
    worker_shutdown_reason="serve.ts exited cleanly with no orphan engine.py serve-stdio worker"
  fi
fi

isolation_status=$(git -C "$REPO" status --porcelain -- packages openbio/TOUCHED.md 2>/dev/null || true)
if [ "$shutdown_ok" -eq 1 ] && [ -z "$isolation_status" ]; then
  pass "clean shutdown & isolation: $worker_shutdown_reason; packages/ and openbio/TOUCHED.md untouched"
else
  fail "clean shutdown & isolation: no orphan engine.py worker after serve.ts exits; packages/ and openbio/TOUCHED.md untouched (shutdown=${worker_shutdown_reason}; isolation=${isolation_status:-ok})"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
