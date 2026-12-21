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
VOICES_JSON="$VOICE/voices.json"
KOKORO_VOICES="$VOICE/models/kokoro/voices-v1.0.bin"
PIPER_DIR="$VOICE/models/piper"

VT_IDS='["director","sophie-reg","jenny-md","bob-biostats","marcus-cmc","hannah-clinpharm","anders-nonclinical","claire-writer","nadia-qa","victor-redteam","ectd-publisher"]'
REGISTRY_IDS='["director","sophie-reg","jenny-md","bob-biostats","marcus-cmc","hannah-clinpharm","anders-nonclinical","claire-writer","nadia-qa","victor-redteam","ectd-publisher","chat"]'
SPEECH_TEXT="The regulatory strategy for the Phase 3 clinical protocol requires a pre-IND meeting and a robust biostatistical analysis plan."

TMP="$(mktemp -d "${TMPDIR:-/tmp}/vt2_1-check.XXXXXX")"

cleanup() {
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

run_offline() {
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

# Row 1: repo-local isolation (no tracked runtime artifacts, no upstream edits).
row1_reason=$(python3 - "$REPO" <<'PY'
import subprocess
import sys
from pathlib import Path

repo = Path(sys.argv[1])
voice = repo / "openbio" / "voice"
errors = []

for rel in (".venv", "models"):
    if not (voice / rel).is_dir():
        errors.append(f"missing openbio/voice/{rel}")

for rel in (".venv", "models", ".cache"):
    path = f"openbio/voice/{rel}"
    status = subprocess.run(
        ["git", "status", "--porcelain", "--", path],
        cwd=repo,
        capture_output=True,
        text=True,
    ).stdout.strip()
    if status:
        errors.append(f"git status shows {rel}: {status.splitlines()[0]}")
    tracked = subprocess.run(
        ["git", "ls-files", "--", path],
        cwd=repo,
        capture_output=True,
        text=True,
    ).stdout.strip()
    if tracked:
        errors.append(f"tracked files under {rel}")
    ignored = subprocess.run(
        ["git", "check-ignore", "-q", path],
        cwd=repo,
    ).returncode
    if ignored != 0:
        errors.append(f"{rel} is not ignored by openbio/voice/.gitignore")

upstream = subprocess.run(
    ["git", "status", "--porcelain", "--", "openbio/TOUCHED.md", "packages"],
    cwd=repo,
    capture_output=True,
    text=True,
).stdout.strip()
if upstream:
    errors.append("openbio/TOUCHED.md or packages/ modified: " + upstream.splitlines()[0])

print("ok" if not errors else "; ".join(errors[:5]))
PY
)
if [ "$row1_reason" = "ok" ]; then
  pass "repo-local isolation: .venv and models under openbio/voice; runtime artifacts ignored/untracked; TOUCHED.md and packages/ untouched"
else
  fail "repo-local isolation: .venv and models under openbio/voice; runtime artifacts ignored/untracked; TOUCHED.md and packages/ untouched (${row1_reason:-no result})"
fi

# Row 2: Piper default registry, 11 distinct Piper voices + chat, and Kokoro fallback metadata.
if run_offline "$VENV_PY" "$ENGINE" status >"$TMP/status.json" 2>"$TMP/status.err"; then
  row2_reason=$("$VENV_PY" - "$TMP/status.json" "$VOICES_JSON" "$KOKORO_VOICES" "$REGISTRY_IDS" "$PIPER_DIR" <<'PY'
import json
import sys

import numpy as np

status_path, registry_path, voices_path, vt_ids_json, piper_dir = sys.argv[1:6]
expected_agents = json.loads(vt_ids_json)
errors = []

try:
    with open(status_path, encoding="utf-8") as handle:
        status = json.load(handle)
except Exception as error:
    print(f"unreadable status JSON: {error}")
    raise SystemExit(0)

if status.get("ok") is not True:
    errors.append(f"status ok={status.get('ok')!r} missing={status.get('missing')!r}")
if status.get("stt_ready") is not True or status.get("tts_ready") is not True:
    errors.append(f"readiness stt={status.get('stt_ready')!r} tts={status.get('tts_ready')!r}")
if status.get("tts_engine") != "piper":
    errors.append(f"status tts_engine={status.get('tts_engine')!r}, expected piper")
if status.get("tts_model") != "en_US-lessac-medium.onnx":
    errors.append(f"status tts_model={status.get('tts_model')!r}")
if sorted(status.get("mapped_agents") or []) != sorted(expected_agents):
    errors.append(f"status mapped_agents mismatch: {status.get('mapped_agents')!r}")
if not isinstance(status.get("voices_count"), int) or status.get("voices_count", 0) < 11:
    errors.append(f"status voices_count={status.get('voices_count')!r}")

try:
    with open(registry_path, encoding="utf-8") as handle:
        registry = json.load(handle)
except Exception as error:
    print(f"unreadable voices.json: {error}")
    raise SystemExit(0)

if not isinstance(registry, dict):
    print("voices.json is not an object")
    raise SystemExit(0)

try:
    with np.load(voices_path, allow_pickle=False) as archive:
        available = set(archive.files)
except Exception as error:
    print(f"unreadable voices-v1.0.bin: {error}")
    raise SystemExit(0)

if sorted(registry.keys()) != sorted(expected_agents):
    missing = sorted(set(expected_agents) - set(registry))
    extra = sorted(set(registry) - set(expected_agents))
    errors.append(f"registry agent mismatch missing={missing} extra={extra}")

voices = []
kokoro_voices = []
piper_keys = []
for agent in expected_agents:
    entry = registry.get(agent)
    if not isinstance(entry, dict):
        errors.append(f"{agent}: missing entry")
        continue
    for field in ("voice", "lang", "speed", "label", "kokoro", "piper"):
        if field not in entry:
            errors.append(f"{agent}: missing {field}")
    voice = entry.get("voice")
    lang = entry.get("lang")
    speed = entry.get("speed")
    if not isinstance(voice, str) or not voice:
        errors.append(f"{agent}: invalid voice")
        continue
    expected_lang = "en-us" if voice.startswith(("af_", "am_")) else "en-gb" if voice.startswith(("bf_", "bm_")) else None
    if expected_lang is None:
        errors.append(f"{agent}: non-English voice {voice}")
    if lang != expected_lang:
        errors.append(f"{agent}: lang={lang!r} for {voice}")
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 0.5 <= speed <= 2.0:
        errors.append(f"{agent}: invalid speed {speed!r}")
    if voice not in available:
        errors.append(f"{agent}: voice {voice} absent from voices-v1.0.bin")
    voices.append(voice)

    kokoro = entry.get("kokoro")
    if not isinstance(kokoro, dict):
        errors.append(f"{agent}: invalid kokoro metadata")
    else:
        kvoice = kokoro.get("voice")
        klang = kokoro.get("lang")
        kspeed = kokoro.get("speed")
        if kvoice != voice or klang != lang or kspeed != speed:
            errors.append(f"{agent}: kokoro metadata mismatch")
        if not isinstance(kvoice, str) or kvoice not in available:
            errors.append(f"{agent}: kokoro voice {kvoice!r} absent from voices-v1.0.bin")
        if isinstance(kvoice, str):
            kokoro_voices.append(kvoice)

    piper = entry.get("piper")
    if not isinstance(piper, dict):
        errors.append(f"{agent}: invalid piper metadata")
    else:
        model = piper.get("model")
        speaker_id = piper.get("speaker_id")
        if not isinstance(model, str) or not model.endswith(".onnx"):
            errors.append(f"{agent}: invalid piper model {model!r}")
        else:
            model_path = f"{piper_dir}/{model}"
            config_path = f"{model_path}.json"
            import os

            if not os.path.isfile(model_path) or os.path.getsize(model_path) <= 0:
                errors.append(f"{agent}: missing piper model {model}")
            if not os.path.isfile(config_path) or os.path.getsize(config_path) <= 0:
                errors.append(f"{agent}: missing piper config {model}.json")
            if agent != "chat":
                piper_keys.append((model, speaker_id))

if len(voices) != 12 or len(set(voices)) != 12:
    errors.append(f"expected 12 unique Kokoro voices (11 agents + chat), got {len(voices)} mapped / {len(set(voices))} unique")
if len(kokoro_voices) != 12 or len(set(kokoro_voices)) != 12:
    errors.append(f"expected 12 unique Kokoro metadata voices, got {len(kokoro_voices)} / {len(set(kokoro_voices))}")
if len(piper_keys) != 11 or len(set(piper_keys)) != 11:
    errors.append(f"expected 11 unique Piper agent voices, got {len(piper_keys)} / {len(set(piper_keys))}")

if errors:
    print("; ".join(errors[:6]))
else:
    print(f"ok|{len(registry)} registry entries (11 agents + chat) -> {len(set(voices))} unique Kokoro metadata voices and {len(set(piper_keys))} unique Piper agent voices; {len(available)} Kokoro voices in voices-v1.0.bin")
PY
  )
  if [ "${row2_reason#ok|}" != "$row2_reason" ]; then
    pass "voice registry: status ok default Piper, all 11 agents + chat mapped with Piper metadata and 12 unique Kokoro voices present in voices-v1.0.bin (${row2_reason#ok|})"
  else
    fail "voice registry: status ok default Piper, all 11 agents + chat mapped with Piper metadata and 12 unique Kokoro voices present in voices-v1.0.bin (${row2_reason:-no result})"
  fi
else
  fail "voice registry: status ok default Piper, all 11 agents + chat mapped with Piper metadata and 12 unique Kokoro voices present in voices-v1.0.bin (status command failed: $(tail -n 1 "$TMP/status.err" 2>/dev/null))"
fi


# Row 3: offline TTS for two distinct voices + CPU speed.
tts_director_ok=0
tts_bob_ok=0
if run_offline "$VENV_PY" "$ENGINE" speak --agent director --text "$SPEECH_TEXT" --out "$TMP/director.wav" >"$TMP/tts_director.json" 2>"$TMP/tts_director.err"; then
  tts_director_ok=1
fi
if run_offline "$VENV_PY" "$ENGINE" speak --agent bob-biostats --text "$SPEECH_TEXT" --out "$TMP/bob.wav" >"$TMP/tts_bob.json" 2>"$TMP/tts_bob.err"; then
  tts_bob_ok=1
fi

row3_reason=$("$VENV_PY" - "$TMP/tts_director.json" "$TMP/tts_bob.json" "$TMP/director.wav" "$TMP/bob.wav" "$tts_director_ok" "$tts_bob_ok" <<'PY'
import hashlib
import json
import sys

import numpy as np
import soundfile as sf

director_json, bob_json, director_wav, bob_wav, director_ok, bob_ok = sys.argv[1:7]
errors = []

def load_json(path, label):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception as error:
        errors.append(f"{label}: unreadable result ({error})")
        return None

if director_ok != "1":
    errors.append("director speak command failed")
if bob_ok != "1":
    errors.append("bob-biostats speak command failed")

dir_data = load_json(director_json, "director")
bob_data = load_json(bob_json, "bob-biostats")

def inspect_audio(wav_path, label):
    try:
        info = sf.info(wav_path)
        samples, sample_rate = sf.read(wav_path, dtype="int16")
    except Exception as error:
        errors.append(f"{label}: invalid WAV ({error})")
        return None, 0.0
    duration = info.frames / float(info.samplerate) if info.samplerate else 0.0
    if info.samplerate != 22050:
        errors.append(f"{label}: samplerate={info.samplerate}, expected 22050")
    if duration <= 1.0:
        errors.append(f"{label}: duration {duration:.2f}s <= 1s")
    peak = int(np.max(np.abs(samples))) if samples.size else 0
    if samples.size == 0 or peak < 100:
        errors.append(f"{label}: silent/empty audio (peak={peak})")
    digest = hashlib.sha256(np.ascontiguousarray(samples).tobytes()).hexdigest()
    return digest, duration

dir_hash, dir_dur = inspect_audio(director_wav, "director")
bob_hash, bob_dur = inspect_audio(bob_wav, "bob-biostats")

if dir_hash and bob_hash and dir_hash == bob_hash:
    errors.append("director and bob-biostats WAV waveforms have identical hashes")

for label, data, expected_agent, expected_voice in (
    ("director", dir_data, "director", "en_US-lessac-medium"),
    ("bob-biostats", bob_data, "bob-biostats", "en_US-ryan-medium"),
):
    if not isinstance(data, dict):
        continue
    if data.get("ok") is not True:
        errors.append(f"{label}: JSON ok={data.get('ok')!r} error={data.get('error')!r}")
    if data.get("engine") != "piper":
        errors.append(f"{label}: engine={data.get('engine')!r}")
    if data.get("agent") != expected_agent:
        errors.append(f"{label}: agent={data.get('agent')!r}")
    if data.get("voice") != expected_voice:
        errors.append(f"{label}: voice={data.get('voice')!r}")
    if not isinstance(data.get("elapsed_sec"), (int, float)) or data.get("elapsed_sec", 0) <= 0:
        errors.append(f"{label}: invalid elapsed_sec")
    if not isinstance(data.get("rtf"), (int, float)) or data.get("rtf", 0) <= 0:
        errors.append(f"{label}: invalid rtf")
    elif data.get("rtf") >= 0.8:
        errors.append(f"{label}: rtf={data.get('rtf')} >= 0.8 (expected faster than real-time Piper)")
    if not isinstance(data.get("duration_sec"), (int, float)) or data.get("duration_sec", 0) <= 1.0:
        errors.append(f"{label}: invalid duration_sec")

if errors:
    print("FAIL|" + "; ".join(errors[:6]))
else:
    print(
        "OK|director=%s elapsed=%ss rtf=%s dur=%ss; bob-biostats=%s elapsed=%ss rtf=%s dur=%ss; distinct waveform hashes"
        % (
            dir_data["voice"],
            dir_data["elapsed_sec"],
            dir_data["rtf"],
            round(dir_dur, 2),
            bob_data["voice"],
            bob_data["elapsed_sec"],
            bob_data["rtf"],
            round(bob_dur, 2),
        )
    )
PY
)
if [ "${row3_reason#OK|}" != "$row3_reason" ]; then
  pass "offline Piper TTS: 2 distinct voices synthesized valid 22.05 kHz WAVs with RTF < 0.8, proxies unset/HF_HUB_OFFLINE=1 (${row3_reason#OK|})"
else
  fail "offline Piper TTS: 2 distinct voices synthesized valid 22.05 kHz WAVs with RTF < 0.8, proxies unset/HF_HUB_OFFLINE=1 (${row3_reason#FAIL|})"
fi

# Row 4: offline STT round-trip on the generated WAV with domain-word accuracy.
row4_reason="FAIL|director.wav was not generated by row 3"
if [ -s "$TMP/director.wav" ] && run_offline "$VENV_PY" "$ENGINE" transcribe --input "$TMP/director.wav" >"$TMP/stt_wav.json" 2>"$TMP/stt_wav.err"; then
  row4_reason=$("$VENV_PY" - "$TMP/stt_wav.json" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print(f"FAIL|unreadable transcribe JSON: {error}")
    raise SystemExit(0)

errors = []
if data.get("ok") is not True:
    errors.append(f"ok={data.get('ok')!r} error={data.get('error')!r}")
text = str(data.get("text") or "")
lowered = text.lower()
for word in ("regulatory", "clinical", "protocol"):
    if word not in lowered:
        errors.append(f"missing domain word '{word}'")
if not isinstance(data.get("duration_sec"), (int, float)) or data.get("duration_sec", 0) <= 1.0:
    errors.append(f"invalid duration_sec={data.get('duration_sec')!r}")
if not isinstance(data.get("elapsed_sec"), (int, float)) or data.get("elapsed_sec", 0) <= 0:
    errors.append(f"invalid elapsed_sec={data.get('elapsed_sec')!r}")
if not isinstance(data.get("rtf"), (int, float)) or data.get("rtf", 0) <= 0:
    errors.append(f"invalid rtf={data.get('rtf')!r}")
if not isinstance(data.get("segments"), list) or not data.get("segments"):
    errors.append("segments missing/empty")

if errors:
    print("FAIL|" + "; ".join(errors) + f" (text={text!r})")
else:
    snippet = text if len(text) <= 140 else text[:137] + "..."
    print(f"OK|elapsed={data['elapsed_sec']}s rtf={data['rtf']} dur={data['duration_sec']}s text={snippet!r}")
PY
  )
fi
if [ "${row4_reason#OK|}" != "$row4_reason" ]; then
  pass "offline STT (WAV round-trip): domain words regulatory/clinical/protocol recovered with HF_HUB_OFFLINE=1 (${row4_reason#OK|})"
else
  fail "offline STT (WAV round-trip): domain words regulatory/clinical/protocol recovered with HF_HUB_OFFLINE=1 (${row4_reason#FAIL|})"
fi

# Row 5: offline STT on compressed Zoom-style M4A transcoded by bundled PyAV, PATH without ffmpeg.
row5_reason="FAIL|director.wav was not generated by row 3"
if [ -s "$TMP/director.wav" ]; then
  mkdir -p "$TMP/empty-bin"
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
    if run_offline PATH="$TMP/empty-bin" "$VENV_PY" "$ENGINE" transcribe --input "$TMP/director.m4a" >"$TMP/stt_m4a.json" 2>"$TMP/stt_m4a.err"; then
      row5_reason=$("$VENV_PY" - "$TMP/stt_m4a.json" "$TMP/director.m4a" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception as error:
    print(f"FAIL|unreadable transcribe JSON: {error}")
    raise SystemExit(0)

errors = []
if data.get("ok") is not True:
    errors.append(f"ok={data.get('ok')!r} error={data.get('error')!r}")
text = str(data.get("text") or "")
lowered = text.lower()
for word in ("regulatory", "clinical", "protocol"):
    if word not in lowered:
        errors.append(f"missing domain word '{word}'")
if not isinstance(data.get("duration_sec"), (int, float)) or data.get("duration_sec", 0) <= 1.0:
    errors.append(f"invalid duration_sec={data.get('duration_sec')!r}")
if not isinstance(data.get("elapsed_sec"), (int, float)) or data.get("elapsed_sec", 0) <= 0:
    errors.append(f"invalid elapsed_sec={data.get('elapsed_sec')!r}")
if not isinstance(data.get("rtf"), (int, float)) or data.get("rtf", 0) <= 0:
    errors.append(f"invalid rtf={data.get('rtf')!r}")

if errors:
    print("FAIL|" + "; ".join(errors) + f" (text={text!r})")
else:
    snippet = text if len(text) <= 140 else text[:137] + "..."
    print(f"OK|m4a/AAC elapsed={data['elapsed_sec']}s rtf={data['rtf']} dur={data['duration_sec']}s text={snippet!r}; PyAV bundled, empty PATH")
PY
      )
    else
      row5_reason="FAIL|transcribe failed on M4A: $(tail -n 1 "$TMP/stt_m4a.err" 2>/dev/null)"
    fi
  else
    row5_reason="FAIL|PyAV M4A transcode failed: $(tail -n 1 "$TMP/transcode.err" 2>/dev/null)"
  fi
fi
if [ "${row5_reason#OK|}" != "$row5_reason" ]; then
  pass "offline STT compressed Zoom-style M4A via bundled PyAV (no system ffmpeg): domain words recovered (${row5_reason#OK|})"
else
  fail "offline STT compressed Zoom-style M4A via bundled PyAV (no system ffmpeg): domain words recovered (${row5_reason#FAIL|})"
fi

# Row 6: persistent serve-stdio JSON-lines worker (ping, status, speak, transcribe, quit).
if row6_reason=$(run_offline "$VENV_PY" - "$VENV_PY" "$ENGINE" "$TMP/stdout.wav" "$TMP/worker.err" <<'PY' 2>"$TMP/worker_check.err"
import json
import os
import select
import subprocess
import sys
import time

python_bin, engine, out_wav, worker_err = sys.argv[1:5]
env = dict(os.environ)
for key in list(env):
    if key.lower() in ("http_proxy", "https_proxy", "all_proxy", "no_proxy"):
        env.pop(key, None)
env.update(
    {
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "HF_DATASETS_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1",
    }
)

errors = []
speak_data = {}
transcribe_data = {}
proc = None
stderr_handle = None

try:
    stderr_handle = open(worker_err, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [python_bin, engine, "serve-stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=stderr_handle,
        text=True,
        bufsize=1,
        env=env,
    )

    def call(payload, timeout=240.0):
        proc.stdin.write(json.dumps(payload) + "\n")
        proc.stdin.flush()
        ready, _, _ = select.select([proc.stdout], [], [], timeout)
        if not ready:
            raise TimeoutError(f"no response for {payload.get('cmd')}")
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError(f"worker closed stdout during {payload.get('cmd')}")
        return json.loads(line)

    ping = call({"id": 1, "cmd": "ping"}, timeout=30.0)
    if ping.get("ok") is not True or ping.get("pong") is not True:
        errors.append(f"ping failed: {ping}")

    status = call({"id": 2, "cmd": "status"}, timeout=30.0)
    if (
        status.get("ok") is not True
        or len(status.get("mapped_agents") or []) != 12
        or status.get("tts_engine") != "piper"
    ):
        errors.append(f"status failed: {status}")

    speak_data = call(
        {
            "id": 3,
            "cmd": "speak",
            "agent": "director",
            "text": "The regulatory strategy for the Phase 3 clinical protocol requires a pre-IND meeting and a robust biostatistical analysis plan.",
            "out": out_wav,
        }
    )
    if speak_data.get("ok") is not True or speak_data.get("engine") != "piper":
        errors.append(f"speak failed: {speak_data}")
    elif not isinstance(speak_data.get("rtf"), (int, float)) or speak_data.get("rtf", 1) >= 0.8:
        errors.append(f"worker speak rtf={speak_data.get('rtf')!r} not < 0.8")

    transcribe_data = call(
        {
            "id": 4,
            "cmd": "transcribe",
            "input": out_wav,
        }
    )
    if transcribe_data.get("ok") is not True:
        errors.append(f"transcribe failed: {transcribe_data}")
    else:
        text = str(transcribe_data.get("text") or "").lower()
        if "regulatory" not in text or "clinical" not in text or "protocol" not in text:
            errors.append(f"transcribe text missing words: {text!r}")

    quit_data = call({"id": 5, "cmd": "quit"}, timeout=30.0)
    if quit_data.get("ok") is not True:
        errors.append(f"quit failed: {quit_data}")
    proc.stdin.close()
    return_code = proc.wait(timeout=15.0)
    if return_code != 0:
        errors.append(f"worker exit code {return_code}")
except Exception as error:
    errors.append(f"exception: {error}")
finally:
    if proc is not None and proc.poll() is None:
        proc.kill()
        try:
            proc.wait(timeout=5.0)
        except Exception:
            pass
    if stderr_handle is not None:
        stderr_handle.close()

if errors:
    detail = "; ".join(errors[:5])
    try:
        with open(worker_err, encoding="utf-8", errors="ignore") as handle:
            tail = " ".join(handle.read().strip().splitlines()[-2:])
        if tail:
            detail += f" | worker stderr: {tail[:240]}"
    except Exception:
        pass
    print(f"FAIL|{detail}")
else:
    print(
        "OK|ping+status+speak+transcribe+quit clean exit; speak elapsed=%ss rtf=%s; transcribe elapsed=%ss rtf=%s text=%r"
        % (
            speak_data.get("elapsed_sec"),
            speak_data.get("rtf"),
            transcribe_data.get("elapsed_sec"),
            transcribe_data.get("rtf"),
            transcribe_data.get("text"),
        )
    )
PY
); then
  if [ "${row6_reason#OK|}" != "$row6_reason" ]; then
    pass "persistent serve-stdio worker: ping + status + speak + transcribe + quit over stdio JSON-lines (${row6_reason#OK|})"
  else
    fail "persistent serve-stdio worker: ping + status + speak + transcribe + quit over stdio JSON-lines (${row6_reason#FAIL|})"
  fi
else
  fail "persistent serve-stdio worker: ping + status + speak + transcribe + quit over stdio JSON-lines (worker check crashed: $(tail -n 1 "$TMP/worker_check.err" 2>/dev/null))"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
