#!/usr/bin/env bash
set -euo pipefail

# OpenBio VT2.1 repo-local offline voice engine setup.
# Keeps every cache, virtual environment, and model inside openbio/voice/.
# Idempotent: existing valid artifacts are reused; pass --force to re-download models.

VOICE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
FORCE=0

usage() {
  cat <<'EOF'
Usage: ./openbio/voice/setup_voice.sh [--force]

Creates openbio/voice/.venv from /usr/bin/python3, installs pinned Python
packages, and downloads the offline Piper + optional Kokoro TTS voices and
faster-whisper STT models inside openbio/voice/models/. No system-wide installs
or extra ports.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=1 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "ERROR: unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

if [ ! -x /usr/bin/python3 ]; then
  echo "ERROR: /usr/bin/python3 is required" >&2
  exit 1
fi

if [ -x "$HOME/.local/bin/uv" ]; then
  UV="$HOME/.local/bin/uv"
elif command -v uv >/dev/null 2>&1; then
  UV="$(command -v uv)"
else
  echo "ERROR: uv not found (looked at $HOME/.local/bin/uv and PATH)" >&2
  exit 1
fi

# Keep all caches, temporary files, and downloads strictly inside openbio/voice/.
export VOICE_DIR
export UV_CACHE_DIR="$VOICE_DIR/.cache/uv"
export HF_HOME="$VOICE_DIR/models/hf"
export XDG_CACHE_HOME="$VOICE_DIR/.cache/xdg"
export UV_PYTHON_DOWNLOADS=never
export UV_PYTHON_INSTALL_DIR="$VOICE_DIR/.cache/uv-python"
export TMPDIR="$VOICE_DIR/.cache/tmp"
export HF_HUB_DISABLE_TELEMETRY=1

mkdir -p \
  "$VOICE_DIR/.cache/uv" \
  "$VOICE_DIR/.cache/xdg" \
  "$VOICE_DIR/.cache/tmp" \
  "$VOICE_DIR/models/hf" \
  "$VOICE_DIR/models/kokoro" \
  "$VOICE_DIR/models/piper" \
  "$VOICE_DIR/models/whisper"

VENV_DIR="$VOICE_DIR/.venv"
VENV_PY="$VENV_DIR/bin/python"

echo "[voice] voice dir: $VOICE_DIR"
echo "[voice] using uv: $UV"
echo "[voice] using python: /usr/bin/python3 ($(/usr/bin/python3 --version 2>&1))"

if [ ! -x "$VENV_PY" ]; then
  echo "[voice] creating repo-local virtual environment in $VENV_DIR"
  "$UV" venv --python /usr/bin/python3 "$VENV_DIR"
else
  echo "[voice] reusing existing virtual environment in $VENV_DIR"
fi

echo "[voice] installing pinned requirements"
"$UV" pip install --python "$VENV_PY" -r "$VOICE_DIR/requirements.txt"

KOKORO_RELEASE_BASE="https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
KOKORO_MODEL="$VOICE_DIR/models/kokoro/kokoro-v1.0.int8.onnx"
KOKORO_VOICES="$VOICE_DIR/models/kokoro/voices-v1.0.bin"
WHISPER_DIR="$VOICE_DIR/models/whisper"

download_asset() {
  local url="$1"
  local dest="$2"
  local label="$3"
  "$VENV_PY" - "$url" "$dest" "$FORCE" "$label" <<'PY'
import os
import shutil
import sys
import urllib.request
from pathlib import Path

url, dest, force_raw, label = sys.argv[1:5]
force = force_raw == "1"
path = Path(dest)

if path.is_file() and path.stat().st_size > 0 and not force:
    size_mb = path.stat().st_size / (1024 * 1024)
    print(f"[voice] keep {label}: {path} ({size_mb:.1f} MiB)")
    raise SystemExit(0)

if path.is_file() and force:
    print(f"[voice] --force set; re-downloading {label}")

path.parent.mkdir(parents=True, exist_ok=True)
tmp = path.with_name(path.name + ".part")
try:
    print(f"[voice] downloading {label}: {url}", flush=True)
    request = urllib.request.Request(url, headers={"User-Agent": "openbio-voice-setup/1.0"})
    with urllib.request.urlopen(request, timeout=180) as response, open(tmp, "wb") as handle:
        expected = response.headers.get("Content-Length")
        shutil.copyfileobj(response, handle, length=1024 * 1024)
    actual = tmp.stat().st_size
    if expected is not None and actual != int(expected):
        raise RuntimeError(f"incomplete download for {label}: got {actual} of {expected} bytes")
    if actual == 0:
        raise RuntimeError(f"empty download for {label}")
    os.replace(tmp, path)
except Exception:
    if tmp.exists():
        tmp.unlink()
    raise
size_mb = path.stat().st_size / (1024 * 1024)
print(f"[voice] cached {label}: {path} ({size_mb:.1f} MiB)")
PY
}

download_asset \
  "$KOKORO_RELEASE_BASE/kokoro-v1.0.int8.onnx" \
  "$KOKORO_MODEL" \
  "Kokoro INT8 ONNX model (kokoro-v1.0.int8.onnx)"

download_asset \
  "$KOKORO_RELEASE_BASE/voices-v1.0.bin" \
  "$KOKORO_VOICES" \
  "Kokoro English voices (voices-v1.0.bin)"

# Piper English medium voices from the free MIT-trained rhasspy/piper-voices
# release on Hugging Face. All binaries + configs stay under models/piper/.
PIPER_RELEASE_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/main/en"
PIPER_MODELS=(
  "en_US/lessac/medium/en_US-lessac-medium"
  "en_GB/alba/medium/en_GB-alba-medium"
  "en_US/amy/medium/en_US-amy-medium"
  "en_US/ryan/medium/en_US-ryan-medium"
  "en_GB/alan/medium/en_GB-alan-medium"
  "en_GB/northern_english_male/medium/en_GB-northern_english_male-medium"
  "en_US/libritts_r/medium/en_US-libritts_r-medium"
)
for piper_rel in "${PIPER_MODELS[@]}"; do
  piper_file="${piper_rel##*/}"
  download_asset \
    "$PIPER_RELEASE_BASE/$piper_rel.onnx" \
    "$VOICE_DIR/models/piper/$piper_file.onnx" \
    "Piper voice model ($piper_file.onnx)"
  download_asset \
    "$PIPER_RELEASE_BASE/$piper_rel.onnx.json" \
    "$VOICE_DIR/models/piper/$piper_file.onnx.json" \
    "Piper voice config ($piper_file.onnx.json)"
done

"$VENV_PY" - "$WHISPER_DIR" "$FORCE" <<'PY'
import shutil
import sys
from pathlib import Path

out_dir = Path(sys.argv[1])
force = sys.argv[2] == "1"
marker = out_dir / "model.bin"

if marker.is_file() and marker.stat().st_size > 0 and not force:
    print(f"[voice] keep faster-whisper base.en: {out_dir}")
    raise SystemExit(0)

if force and out_dir.exists():
    shutil.rmtree(out_dir)
out_dir.mkdir(parents=True, exist_ok=True)

from faster_whisper import download_model

print("[voice] downloading faster-whisper base.en (Systran/faster-whisper-base.en)", flush=True)
cached = download_model("base.en", output_dir=str(out_dir))
if not (out_dir / "model.bin").is_file():
    raise SystemExit(f"ERROR: faster-whisper model missing model.bin in {out_dir}")
print(f"[voice] cached faster-whisper base.en: {cached}")
PY

"$VENV_PY" - "$VOICE_DIR" <<'PY'
import importlib.metadata as metadata
import json
import sys
from pathlib import Path

import numpy as np

voice_dir = Path(sys.argv[1])
models = voice_dir / "models"
registry_path = voice_dir / "voices.json"
voices_bin = models / "kokoro" / "voices-v1.0.bin"
kokoro_onnx = models / "kokoro" / "kokoro-v1.0.int8.onnx"
piper_dir = models / "piper"
whisper_dir = models / "whisper"

required_agents = [
    "director",
    "sophie-reg",
    "jenny-md",
    "bob-biostats",
    "marcus-cmc",
    "hannah-clinpharm",
    "anders-nonclinical",
    "claire-writer",
    "nadia-qa",
    "victor-redteam",
    "ectd-publisher",
]

registry = json.loads(registry_path.read_text(encoding="utf-8"))
if "chat" not in registry:
    raise SystemExit("ERROR: registry is missing the chat voice entry")
for agent in required_agents:
    if agent not in registry:
        raise SystemExit(f"ERROR: registry is missing agent {agent}")
if len(registry) != len(required_agents) + 1:
    raise SystemExit(f"ERROR: expected 11 agents + chat, got {len(registry)} entries")

with np.load(str(voices_bin), allow_pickle=False) as archive:
    available = set(archive.files)

mapped = [registry[agent]["voice"] for agent in required_agents]
missing = [voice for voice in mapped if voice not in available]
duplicates = sorted({voice for voice in mapped if mapped.count(voice) > 1})
if missing:
    raise SystemExit(f"ERROR: Kokoro voices missing from voices-v1.0.bin: {', '.join(missing)}")
if duplicates:
    raise SystemExit(f"ERROR: registry has duplicate Kokoro voices: {', '.join(duplicates)}")
if len(set(mapped)) != 11:
    raise SystemExit(f"ERROR: expected 11 agents mapped to 11 unique Kokoro voices, got {len(set(mapped))}")

piper_voice_keys = []
piper_models = sorted(
    {entry["piper"]["model"] for entry in registry.values() if isinstance(entry, dict) and isinstance(entry.get("piper"), dict)}
)
for model in piper_models:
    model_path = piper_dir / model
    config_path = piper_dir / (model + ".json")
    if not model_path.is_file() or model_path.stat().st_size <= 0:
        raise SystemExit(f"ERROR: missing Piper model {model_path}")
    if not config_path.is_file() or config_path.stat().st_size <= 0:
        raise SystemExit(f"ERROR: missing Piper config {config_path}")
for agent in required_agents:
    piper = registry[agent].get("piper")
    if not isinstance(piper, dict) or not piper.get("model"):
        raise SystemExit(f"ERROR: {agent} missing piper metadata")
    key = (piper.get("model"), piper.get("speaker_id"))
    if key in piper_voice_keys:
        raise SystemExit(f"ERROR: duplicate Piper voice mapping for {agent}: {key}")
    piper_voice_keys.append(key)

print("")
print("OpenBio voice engine installed (repo-local, offline-ready):")
for package in (
    "faster-whisper",
    "kokoro-onnx",
    "piper-tts",
    "soundfile",
    "numpy",
    "onnxruntime",
    "ctranslate2",
    "av",
    "espeakng-loader",
    "phonemizer",
):
    try:
        print(f"  {package}: {metadata.version(package)}")
    except metadata.PackageNotFoundError:
        continue

print("Model paths:")
print(f"  STT (faster-whisper base.en INT8): {whisper_dir}")
print(f"  TTS (default Piper medium):        {piper_dir} ({len(piper_models)} models)")
print(f"  TTS (optional Kokoro INT8 ONNX):   {kokoro_onnx}")
print(f"  Kokoro voices:                     {voices_bin}")
print(f"  Voices in Kokoro release file:     {len(available)}")
print(f"  Registry agents:                   {len(required_agents)} (+ chat) mapped to {len(set(mapped))} unique Kokoro / {len(piper_voice_keys)} unique Piper voices")
PY

echo "[voice] total disk size: $(du -sh "$VOICE_DIR" | awk '{print $1}') ($VOICE_DIR)"
