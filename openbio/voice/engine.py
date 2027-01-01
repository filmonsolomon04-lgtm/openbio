#!/usr/bin/env python3
"""OpenBio repo-local offline speech-to-text and text-to-speech engine (VT2.1).

Uses faster-whisper (base.en, INT8, CPU) for STT and Piper (piper-tts, CPU)
as the default TTS engine, with Kokoro (kokoro-onnx) kept as an optional
secondary engine. Inference is strictly local: offline environment flags are
forced and models are loaded from openbio/voice/models/ with local files only.

CLI commands:
  status
  speak --agent <agentId> --text <text> --out <wav_path> [--engine piper|kokoro]
  transcribe --input <audio_path> [--initial-prompt <text>]
  serve-stdio
"""

from __future__ import annotations

import argparse
import contextlib
import html
import importlib.util
import json
import os
import re
import sys
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

# Force offline behavior before any Hugging Face / faster-whisper imports occur.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_DATASETS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

VOICE_DIR = Path(__file__).resolve().parent


def _models_dir() -> Path:
    explicit = os.environ.get("OPENBIO_VOICE_MODELS_DIR", "").strip()
    if explicit:
        return Path(explicit).expanduser().resolve()
    cache = os.environ.get("OPENBIO_VOICE_CACHE_DIR", "").strip()
    if cache:
        return (Path(cache).expanduser().resolve() / "models")
    return VOICE_DIR / "models"


MODELS_DIR = _models_dir()
KOKORO_DIR = MODELS_DIR / "kokoro"
PIPER_DIR = MODELS_DIR / "piper"
WHISPER_DIR = MODELS_DIR / "whisper"
KOKORO_MODEL = KOKORO_DIR / "kokoro-v1.0.int8.onnx"
KOKORO_VOICES = KOKORO_DIR / "voices-v1.0.bin"
VOICES_JSON = VOICE_DIR / "voices.json"

os.environ.setdefault("HF_HOME", str(MODELS_DIR / "hf"))

STT_MODEL_NAME = "base.en"
TTS_MODEL_NAME = "kokoro-v1.0.int8.onnx"
PIPER_DEFAULT_MODEL = "en_US-lessac-medium.onnx"
PIPER_CACHE_LIMIT = 4
TTS_SAMPLE_RATE = 24000
TTS_ENGINES = ("piper", "kokoro")
DEFAULT_TTS_ENGINE = "piper"
BIOTECH_INITIAL_PROMPT = (
    "FDA, EMA, Pre-IND, PIND, IND, BLA, NDA, 505(b)(2), 351(a), eCTD, CSR, IB, SAP, TFL, "
    "PK/PD, CMC, OPQ, BIMO, RWE, Duchenne muscular dystrophy, DMD, SMA, FSHD, BMD, "
    "muscle fat fraction, PEG-IGF-1, PEGylation, E. coli, solubilisation, solubilization, "
    "refolding, purification, Testosterone Cypionate, Roche, testosterone, Sarcomed AB."
)
MAX_TTS_CHARS = 320
TTS_CHUNK_PAUSE_SEC = 0.18
SUPPORTED_LANGS = ("en-us", "en-gb")
REQUIRED_AGENTS = (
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
)
CHAT_AGENT = "chat"


class EngineError(Exception):
    """User-facing engine error."""


def _nonempty_file(path: Path) -> bool:
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _whisper_ready() -> bool:
    return all(
        _nonempty_file(WHISPER_DIR / name)
        for name in ("model.bin", "config.json", "tokenizer.json")
    )


def _resolve_tts_engine(explicit: str | None = None) -> str:
    value = (explicit or os.environ.get("OPENBIO_TTS_ENGINE") or DEFAULT_TTS_ENGINE).strip().lower()
    if value not in TTS_ENGINES:
        raise EngineError(f"unsupported TTS engine '{value}' (expected one of: {', '.join(TTS_ENGINES)})")
    return value


def _piper_available() -> bool:
    return importlib.util.find_spec("piper_tts") is not None or importlib.util.find_spec("piper") is not None


def _piper_paths(model: str) -> tuple[Path, Path]:
    if not isinstance(model, str) or not model.endswith(".onnx") or Path(model).name != model:
        raise EngineError(f"invalid Piper model filename '{model}'")
    model_path = PIPER_DIR / model
    return model_path, Path(f"{model_path}.json")


def _piper_model_ready(model: str) -> bool:
    try:
        model_path, config_path = _piper_paths(model)
    except EngineError:
        return False
    return _nonempty_file(model_path) and _nonempty_file(config_path)


def _piper_voice_label(model: str, speaker_id: int | None = None) -> str:
    stem = Path(model).stem
    return f"{stem}#spk{speaker_id}" if speaker_id is not None else stem


def _lang_for_voice(voice: str, fallback: str | None = None) -> str:
    if voice.startswith(("af_", "am_")):
        return "en-us"
    if voice.startswith(("bf_", "bm_")):
        return "en-gb"
    if fallback in SUPPORTED_LANGS:
        return fallback
    raise EngineError(f"voice '{voice}' does not have a supported English prefix (af_/am_/bf_/bm_)")


def _read_registry() -> dict[str, Any]:
    if not VOICES_JSON.is_file():
        raise EngineError(f"missing voice registry: {VOICES_JSON}")
    try:
        data = json.loads(VOICES_JSON.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise EngineError(f"invalid voices.json: {error}") from error
    except OSError as error:
        raise EngineError(f"unreadable voices.json: {error}") from error
    if not isinstance(data, dict):
        raise EngineError("voices.json must be a JSON object mapping agent IDs to voice entries")
    return data


def _validate_entry(agent: str, entry: Any) -> dict[str, Any]:
    if not isinstance(entry, dict):
        raise EngineError(f"{agent}: entry must be an object")
    voice = entry.get("voice")
    if not isinstance(voice, str) or not voice.strip():
        raise EngineError(f"{agent}: missing voice")
    voice = voice.strip()

    lang = entry.get("lang")
    if not isinstance(lang, str) or lang not in SUPPORTED_LANGS:
        raise EngineError(f"{agent}: invalid lang {lang!r}")
    expected_lang = _lang_for_voice(voice)
    if lang != expected_lang:
        raise EngineError(f"{agent}: lang {lang!r} does not match voice {voice!r} ({expected_lang})")

    speed = entry.get("speed", 1.0)
    if isinstance(speed, bool) or not isinstance(speed, (int, float)):
        raise EngineError(f"{agent}: invalid speed {speed!r}")
    speed = float(speed)
    if not 0.5 <= speed <= 2.0:
        raise EngineError(f"{agent}: speed must be between 0.5 and 2.0, got {speed}")

    label = entry.get("label")
    if not isinstance(label, str) or not label.strip():
        raise EngineError(f"{agent}: missing label")

    piper = entry.get("piper")
    if not isinstance(piper, dict):
        raise EngineError(f"{agent}: missing piper configuration")
    model = piper.get("model")
    if not isinstance(model, str) or not model.strip():
        raise EngineError(f"{agent}: missing piper model")
    model = model.strip()
    _piper_paths(model)  # validates safe filename

    speaker_id = piper.get("speaker_id")
    if speaker_id is not None:
        if isinstance(speaker_id, bool) or not isinstance(speaker_id, int) or speaker_id < 0:
            raise EngineError(f"{agent}: invalid piper speaker_id {speaker_id!r}")

    length_scale = piper.get("length_scale", 1.0)
    if isinstance(length_scale, bool) or not isinstance(length_scale, (int, float)):
        raise EngineError(f"{agent}: invalid piper length_scale {length_scale!r}")
    length_scale = float(length_scale)
    if not 0.25 <= length_scale <= 4.0:
        raise EngineError(f"{agent}: piper length_scale out of range: {length_scale}")

    return {
        "voice": voice,
        "lang": lang,
        "speed": speed,
        "label": label.strip(),
        "piper": {
            "model": model,
            "speaker_id": speaker_id,
            "length_scale": length_scale,
        },
    }


def _load_registry() -> dict[str, dict[str, Any]]:
    raw = _read_registry()
    return {agent: _validate_entry(agent, entry) for agent, entry in raw.items()}


def _available_voices() -> list[str]:
    if not _nonempty_file(KOKORO_VOICES):
        return []
    import numpy as np

    with np.load(str(KOKORO_VOICES), allow_pickle=False) as archive:
        return sorted(archive.files)


def get_status(engine: str | None = None) -> dict[str, Any]:
    tts_engine = _resolve_tts_engine(engine)
    missing: list[str] = []

    required_modules = ("faster_whisper", "soundfile", "numpy")
    missing_modules = [name for name in required_modules if importlib.util.find_spec(name) is None]
    for name in missing_modules:
        missing.append(f"python_package:{name}")

    if tts_engine == "piper":
        piper_module_ok = _piper_available()
        if not piper_module_ok:
            missing.append("python_package:piper_tts")
        kokoro_module_ok = True
    else:
        kokoro_module_ok = importlib.util.find_spec("kokoro_onnx") is not None
        if not kokoro_module_ok:
            missing.append("python_package:kokoro_onnx")
        piper_module_ok = True

    stt_ready = _whisper_ready()
    if not stt_ready:
        missing.append("stt_model:base.en")

    available: list[str] = []
    if _nonempty_file(KOKORO_VOICES):
        try:
            available = _available_voices()
        except Exception:  # noqa: BLE001 - reported below when Kokoro is active
            available = []

    mapped_agents: list[str] = []
    normalized_entries: dict[str, dict[str, Any]] = {}
    raw: dict[str, Any] = {}
    try:
        raw = _read_registry()
        mapped_agents = list(raw.keys())
    except EngineError as error:
        missing.append(f"voices.json:{error}")

    if raw:
        for agent in REQUIRED_AGENTS + (CHAT_AGENT,):
            if agent not in raw:
                missing.append(f"voices.json:missing_agent:{agent}")

        seen_kokoro: dict[str, str] = {}
        seen_piper: dict[tuple[str, int | None], str] = {}
        for agent, entry in raw.items():
            try:
                normalized = _validate_entry(agent, entry)
            except EngineError as error:
                missing.append(f"voices.json:{error}")
                continue
            normalized_entries[agent] = normalized
            voice = normalized["voice"]
            if tts_engine == "kokoro" and available and voice not in available:
                missing.append(f"voices.json:{agent}:voice_not_in_voices_bin:{voice}")
            if voice in seen_kokoro:
                missing.append(f"voices.json:{agent}:duplicate_voice:{voice}:also:{seen_kokoro[voice]}")
            else:
                seen_kokoro[voice] = agent

            piper = normalized["piper"]
            piper_key = (piper["model"], piper["speaker_id"])
            if agent != CHAT_AGENT:
                if piper_key in seen_piper:
                    missing.append(
                        f"voices.json:{agent}:duplicate_piper_voice:{piper_key}:also:{seen_piper[piper_key]}"
                    )
                else:
                    seen_piper[piper_key] = agent

    if tts_engine == "piper":
        piper_models = sorted({entry["piper"]["model"] for entry in normalized_entries.values()})
        if not piper_models:
            missing.append("tts_model:piper")
        for model in piper_models:
            if not _piper_model_ready(model):
                missing.append(f"tts_model:piper/{model}")
        piper_files_ok = bool(piper_models) and all(_piper_model_ready(model) for model in piper_models)
        tts_ready = bool(piper_module_ok and piper_files_ok)
        voices_count = len(
            {(entry["piper"]["model"], entry["piper"]["speaker_id"]) for entry in normalized_entries.values()}
        )
        tts_model = PIPER_DEFAULT_MODEL
    else:
        kokoro_model_ok = _nonempty_file(KOKORO_MODEL)
        kokoro_voices_ok = _nonempty_file(KOKORO_VOICES)
        if not kokoro_model_ok:
            missing.append(f"tts_model:{KOKORO_MODEL.name}")
        if not kokoro_voices_ok:
            missing.append(f"tts_voices:{KOKORO_VOICES.name}")
        if kokoro_voices_ok and not available:
            missing.append(f"tts_voices_empty_or_unreadable:{KOKORO_VOICES.name}")
        tts_ready = bool(kokoro_module_ok and kokoro_model_ok and kokoro_voices_ok and available)
        voices_count = len(available)
        tts_model = KOKORO_MODEL.name

    ok = bool(stt_ready and tts_ready and not missing)
    return {
        "ok": ok,
        "stt_ready": bool(stt_ready),
        "tts_ready": bool(tts_ready),
        "tts_engine": tts_engine,
        "stt_model": STT_MODEL_NAME,
        "tts_model": tts_model,
        "voices_count": voices_count,
        "mapped_agents": mapped_agents,
        "missing": missing,
    }


def _load_kokoro() -> Any:
    if not _nonempty_file(KOKORO_MODEL):
        raise EngineError(f"missing Kokoro model: {KOKORO_MODEL} (run setup_voice.sh)")
    if not _nonempty_file(KOKORO_VOICES):
        raise EngineError(f"missing Kokoro voices file: {KOKORO_VOICES} (run setup_voice.sh)")
    from kokoro_onnx import Kokoro

    return Kokoro(str(KOKORO_MODEL), str(KOKORO_VOICES))


def _import_piper() -> tuple[Any, Any]:
    try:
        from piper_tts import PiperVoice, SynthesisConfig
    except ImportError:
        try:
            from piper import PiperVoice, SynthesisConfig
        except ImportError as error:
            raise EngineError("piper-tts is not installed; run setup_voice.sh") from error
    return PiperVoice, SynthesisConfig


def _load_piper_voice(model: str) -> Any:
    model_path, config_path = _piper_paths(model)
    if not _nonempty_file(model_path):
        raise EngineError(f"missing Piper model: {model_path} (run setup_voice.sh)")
    if not _nonempty_file(config_path):
        raise EngineError(f"missing Piper config: {config_path} (run setup_voice.sh)")
    PiperVoice, _ = _import_piper()
    return PiperVoice.load(str(model_path), config_path=str(config_path), use_cuda=False)


def _get_piper_voice(model: str, cache: OrderedDict[str, Any] | None = None) -> Any:
    if cache is not None and model in cache:
        cache.move_to_end(model)
        return cache[model]
    voice = _load_piper_voice(model)
    if cache is not None:
        cache[model] = voice
        while len(cache) > PIPER_CACHE_LIMIT:
            cache.popitem(last=False)
    return voice


def _load_whisper() -> Any:
    if not _whisper_ready():
        raise EngineError(f"missing faster-whisper base.en model: {WHISPER_DIR} (run setup_voice.sh)")
    from faster_whisper import WhisperModel

    cpu_threads = max(1, min(8, os.cpu_count() or 4))
    return WhisperModel(
        str(WHISPER_DIR),
        device="cpu",
        compute_type="int8",
        cpu_threads=cpu_threads,
        num_workers=1,
        local_files_only=True,
    )


_EMOJI_RE = re.compile(
    "["
    "\U0001F000-\U0001FAFF"
    "\U00002600-\U000027BF"
    "\U00002B00-\U00002BFF"
    "\uFE0F\u200D\u20E3"
    "]"
)
_PREAMBLE_FROM_RE = re.compile(
    r"^from\s+[^()\n]{1,60}\([^()\n]*(?:director|lead|writer|publisher|reviewer|"
    r"biostatistician|specialist|verifier|affairs|manager|officer|scientist|engineer|"
    r"team|qa|qc|medical|regulatory|clinical|cmc|nonclinical|pharmacology)[^()\n]*\)[^\n]*$",
    re.IGNORECASE,
)
_PREAMBLE_WORKSPACE_RE = re.compile(r"^workspace note\s*:[^\n]*$", re.IGNORECASE)
_PREAMBLE_READONLY_RE = re.compile(
    r"^read-only\b[^\n]*(?:nothing was edited|no edits were made|no files were edited|no files were changed)[^\n]*$",
    re.IGNORECASE,
)


def _is_spoken_preamble_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return False
    return bool(
        _PREAMBLE_FROM_RE.match(stripped)
        or _PREAMBLE_WORKSPACE_RE.match(stripped)
        or _PREAMBLE_READONLY_RE.match(stripped)
    )


def _strip_spoken_preamble(text: str) -> str:
    """Drop leading metadata/boilerplate lines so speech starts with substance."""
    lines = text.split("\n")
    index = 0
    while index < len(lines):
        stripped = lines[index].strip()
        if not stripped:
            index += 1
            continue
        if _is_spoken_preamble_line(stripped):
            index += 1
            continue
        break
    return "\n".join(lines[index:]).strip()


def _clean_markdown_for_speech(text: str) -> str:
    """Convert common Markdown noise into clean spoken English."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")

    # Drop fenced code blocks, but keep inline code content.
    text = re.sub(r"```.*?```", " ", text, flags=re.DOTALL)
    text = re.sub(r"`([^`]*)`", r"\1", text)

    # Links/images -> their human-visible label; bare URLs -> nothing.
    text = re.sub(r"!\[([^\]]*)\]\([^)]+\)", r"\1", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    text = re.sub(r"<https?://[^>]+>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"https?://[^\s<>()]+", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"\bwww\.[^\s<>()]+", " ", text, flags=re.IGNORECASE)

    # Remove HTML tags and citation-style bracket numbers.
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"\[\d+(?:\s*[,\-]\s*\d+)*\]", "", text)
    text = html.unescape(text)

    # Block-level Markdown markers.
    text = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", text)
    text = re.sub(r"(?m)^\s{0,3}>\s?", "", text)
    text = re.sub(r"(?m)^\s*([-*_]\s*){3,}$", " ", text)
    text = re.sub(r"(?m)^\s*[-*+]\s+", "", text)
    text = re.sub(r"(?m)^\s*\d+[.)]\s+", "", text)

    # Inline emphasis markers (leave ordinary words intact).
    text = re.sub(r"\*\*([^*]+)\*\*", r"\1", text)
    text = re.sub(r"__([^_]+)__", r"\1", text)
    text = re.sub(r"(?<!\w)\*([^*\n]+)\*(?!\w)", r"\1", text)
    text = re.sub(r"(?<!\w)_([^_\n]+)_(?!\w)", r"\1", text)

    # Tables and stray Markdown decoration.
    text = text.replace("|", ", ")
    text = re.sub(r",\s*,+", ",", text)
    text = re.sub(r"[*#`~^]+", " ", text)
    text = re.sub(r"_+", " ", text)
    text = text.replace("&", " and ")
    text = text.replace("\u00a0", " ")

    # Remove decor/warning emojis that do not belong in spoken prose.
    text = _EMOJI_RE.sub(" ", text)

    # Drop leading metadata boilerplate lines before whitespace collapse.
    text = _strip_spoken_preamble(text)

    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    text = re.sub(r"\s+([,.;:!?])", r"\1", text)
    text = re.sub(r"([,;:])(?=\S)", r"\1 ", text)
    return text.strip()


_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
_ABBREV_END_RE = re.compile(
    r"(?:\b(?:e\.g|i\.e|vs|dr|mr|mrs|ms|prof|no|fig|eq|approx|st|u\.s|u\.k)\.)$",
    re.IGNORECASE,
)


def _split_sentences(paragraph: str) -> list[str]:
    parts = [part.strip() for part in _SENTENCE_SPLIT_RE.split(paragraph.strip()) if part.strip()]
    merged: list[str] = []
    for part in parts:
        if merged and _ABBREV_END_RE.search(merged[-1]):
            merged[-1] = merged[-1] + " " + part
        else:
            merged.append(part)
    return merged


def _split_long_sentence(sentence: str, max_chars: int) -> list[str]:
    pieces: list[str] = []
    remaining = sentence.strip()
    clause_separators = (", ", "; ", ": ", " \u2014 ", " \u2013 ", " - ")

    while len(remaining) > max_chars:
        window = remaining[: max_chars + 1]
        min_cut = max(1, max_chars // 3)
        cuts = []
        for separator in clause_separators:
            index = window.rfind(separator)
            if index >= min_cut:
                cuts.append(index + len(separator))
        cut = max(cuts) if cuts else -1
        if cut < 0:
            index = window.rfind(" ")
            if index >= min_cut:
                cut = index + 1
        if cut < 0:
            cut = max_chars

        piece = remaining[:cut].strip()
        if piece:
            pieces.append(piece)
        remaining = remaining[cut:].strip()

    if remaining:
        pieces.append(remaining)
    return pieces


def _split_for_tts(text: str, max_chars: int = MAX_TTS_CHARS) -> list[str]:
    """Split text into clean sentence/paragraph chunks under Kokoro's phoneme limits."""
    chunks: list[str] = []
    paragraphs = re.split(r"\n\s*\n+|\n+", text)
    for paragraph in paragraphs:
        normalized = re.sub(r"\s+", " ", paragraph).strip()
        if not normalized:
            continue
        current = ""
        for sentence in _split_sentences(normalized):
            for piece in _split_long_sentence(sentence, max_chars):
                if not current:
                    current = piece
                elif len(current) + 1 + len(piece) <= max_chars:
                    current = current + " " + piece
                else:
                    chunks.append(current.strip())
                    current = piece
        if current.strip():
            chunks.append(current.strip())
    return [chunk for chunk in chunks if chunk]


def _synthesize(
    kokoro: Any,
    text: str,
    voice: str,
    lang: str,
    speed: float,
    raw: bool = False,
) -> tuple[Any, int, int]:
    import numpy as np

    spoken = text if raw else _clean_markdown_for_speech(text)
    if not spoken.strip():
        raise EngineError("no speakable text remained after cleaning")

    chunks = _split_for_tts(spoken)
    if not chunks:
        raise EngineError("no speakable text remained after splitting")

    parts = []
    sample_rate = TTS_SAMPLE_RATE
    for index, chunk in enumerate(chunks):
        audio, sample_rate = kokoro.create(chunk, voice=voice, speed=speed, lang=lang)
        waveform = np.asarray(audio, dtype=np.float32).reshape(-1)
        parts.append(waveform)
        if index != len(chunks) - 1:
            parts.append(np.zeros(int(TTS_CHUNK_PAUSE_SEC * sample_rate), dtype=np.float32))

    combined = parts[0] if len(parts) == 1 else np.concatenate(parts)
    combined = np.clip(combined, -1.0, 1.0)
    return combined, int(sample_rate), len(chunks)


def _synthesize_piper(
    voice: Any,
    text: str,
    *,
    length_scale: float,
    speaker_id: int | None,
    raw: bool = False,
) -> tuple[Any, int, int]:
    import numpy as np

    spoken = text if raw else _clean_markdown_for_speech(text)
    if not spoken.strip():
        raise EngineError("no speakable text remained after cleaning")

    _, SynthesisConfig = _import_piper()
    config = SynthesisConfig(
        speaker_id=speaker_id,
        length_scale=length_scale,
        sentence_silence=0.12,
    )
    parts: list[Any] = []
    sample_rate = 22050
    chunks = 0
    for chunk in voice.synthesize(spoken, syn_config=config):
        waveform = np.asarray(chunk.audio_float_array, dtype=np.float32).reshape(-1)
        if waveform.size == 0:
            continue
        sample_rate = int(chunk.sample_rate or sample_rate)
        parts.append(waveform)
        chunks += 1
    if not parts:
        raise EngineError("Piper produced no speakable audio")

    combined = parts[0] if len(parts) == 1 else np.concatenate(parts)
    combined = np.clip(combined, -1.0, 1.0)
    return combined, sample_rate, chunks


def speak(
    agent: str,
    text: str,
    out: str,
    *,
    voice_override: str | None = None,
    speed_override: float | None = None,
    raw: bool = False,
    engine: str | None = None,
    kokoro: Any | None = None,
    piper_cache: OrderedDict[str, Any] | None = None,
) -> dict[str, Any]:
    started = time.perf_counter()

    tts_engine = _resolve_tts_engine(engine)
    registry = _load_registry()
    if agent not in registry:
        raise EngineError(f"unknown agent '{agent}' (expected one of: {', '.join(registry)})")
    entry = registry[agent]

    speed = entry["speed"] if speed_override is None else float(speed_override)
    if not 0.5 <= speed <= 2.0:
        raise EngineError(f"speed must be between 0.5 and 2.0, got {speed}")
    if not text or not text.strip():
        raise EngineError("text must not be empty")

    if tts_engine == "kokoro":
        voice = (
            voice_override.strip()
            if isinstance(voice_override, str) and voice_override.strip()
            else entry["voice"]
        )
        lang = _lang_for_voice(voice, fallback=entry["lang"])
        if kokoro is None:
            kokoro = _load_kokoro()
        audio, sample_rate, _ = _synthesize(kokoro, text, voice, lang, speed, raw=raw)
    else:
        piper = entry["piper"]
        model = piper["model"]
        if isinstance(voice_override, str) and voice_override.strip():
            requested = voice_override.strip()
            candidate = requested if requested.endswith(".onnx") else f"{requested}.onnx"
            if _piper_model_ready(candidate):
                model = candidate
            elif candidate == piper["model"]:
                model = candidate
            else:
                raise EngineError(f"unknown Piper voice model '{voice_override}'")
        speaker_id = piper["speaker_id"] if model == piper["model"] else None
        length_scale = piper["length_scale"] / speed
        voice = _piper_voice_label(model, speaker_id)
        lang = "en-gb" if model.startswith("en_GB") else "en-us"
        piper_voice = _get_piper_voice(model, piper_cache)
        audio, sample_rate, _ = _synthesize_piper(
            piper_voice,
            text,
            length_scale=length_scale,
            speaker_id=speaker_id,
            raw=raw,
        )

    import soundfile as sf

    out_path = Path(out).expanduser()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_path), audio, sample_rate, format="WAV", subtype="PCM_16")

    elapsed = time.perf_counter() - started
    duration = len(audio) / float(sample_rate) if sample_rate else 0.0
    rtf = elapsed / duration if duration > 0 else 0.0
    return {
        "ok": True,
        "engine": tts_engine,
        "agent": agent,
        "voice": voice,
        "lang": lang,
        "duration_sec": round(duration, 3),
        "elapsed_sec": round(elapsed, 3),
        "rtf": round(rtf, 3),
        "out": str(out_path),
    }


def transcribe(
    audio_path: str,
    *,
    whisper: Any | None = None,
    initial_prompt: str | None = None,
) -> dict[str, Any]:
    started = time.perf_counter()
    path = Path(audio_path).expanduser()
    if not path.is_file():
        raise EngineError(f"input audio not found: {path}")

    if whisper is None:
        whisper = _load_whisper()

    prompt = initial_prompt
    if prompt is None:
        prompt = os.environ.get("OPENBIO_WHISPER_PROMPT") or BIOTECH_INITIAL_PROMPT
    prompt = prompt.strip() if isinstance(prompt, str) else ""

    segment_iter, info = whisper.transcribe(
        str(path),
        language="en",
        beam_size=5,
        vad_filter=False,
        initial_prompt=prompt or None,
    )

    segments: list[dict[str, Any]] = []
    texts: list[str] = []
    for segment in segment_iter:
        segment_text = segment.text.strip()
        if not segment_text:
            continue
        texts.append(segment_text)
        segments.append(
            {
                "start": round(float(segment.start), 3),
                "end": round(float(segment.end), 3),
                "text": segment_text,
            }
        )

    elapsed = time.perf_counter() - started
    duration = float(getattr(info, "duration", 0.0) or 0.0)
    if duration <= 0 and segments:
        duration = float(segments[-1]["end"])
    rtf = elapsed / duration if duration > 0 else 0.0
    language = getattr(info, "language", None) or "en"

    return {
        "ok": True,
        "text": " ".join(texts).strip(),
        "language": language,
        "duration_sec": round(duration, 3),
        "elapsed_sec": round(elapsed, 3),
        "rtf": round(rtf, 3),
        "segments": segments,
    }


class StdioWorker:
    """Lazy-loading persistent worker for newline-delimited JSON RPC over stdio."""

    def __init__(self) -> None:
        self._kokoro: Any | None = None
        self._whisper: Any | None = None
        self._piper_cache: OrderedDict[str, Any] = OrderedDict()

    def _pick(self, request: dict[str, Any], params: dict[str, Any], *keys: str) -> Any:
        for key in keys:
            if key in request:
                return request[key]
            if key in params:
                return params[key]
        return None

    def _speak_text(self, request: dict[str, Any], params: dict[str, Any]) -> str | None:
        text = self._pick(request, params, "text")
        if isinstance(text, str):
            return text
        text_file = self._pick(request, params, "text_file", "textFile")
        if isinstance(text_file, str) and text_file.strip():
            return Path(text_file).expanduser().read_text(encoding="utf-8")
        return None

    def handle(self, request: Any) -> tuple[dict[str, Any], bool]:
        if not isinstance(request, dict):
            raise EngineError("request must be a JSON object")

        params = request.get("params")
        if not isinstance(params, dict):
            params = {}

        command = self._pick(request, params, "cmd", "command", "action", "method")
        if not isinstance(command, str) or not command.strip():
            raise EngineError("request is missing cmd/command/action")
        command = command.strip().lower()

        if command == "ping":
            return {"ok": True, "pong": True}, False

        if command == "status":
            engine = self._pick(request, params, "engine")
            if engine is not None and not isinstance(engine, str):
                raise EngineError("engine must be a string")
            return get_status(engine), False

        if command == "quit":
            return {"ok": True, "bye": True}, True

        if command == "speak":
            agent = self._pick(request, params, "agent")
            if not isinstance(agent, str) or not agent.strip():
                raise EngineError("speak requires agent")
            text = self._speak_text(request, params)
            if text is None:
                raise EngineError("speak requires text or text_file")
            out = self._pick(request, params, "out", "out_path", "output")
            if not isinstance(out, str) or not out.strip():
                raise EngineError("speak requires out")
            voice = self._pick(request, params, "voice")
            speed = self._pick(request, params, "speed")
            if speed is not None:
                if isinstance(speed, bool) or not isinstance(speed, (int, float)):
                    raise EngineError("speed must be a number")
                speed = float(speed)
            raw = bool(self._pick(request, params, "raw") or False)
            engine = self._pick(request, params, "engine")
            if engine is not None and not isinstance(engine, str):
                raise EngineError("engine must be a string")
            resolved_engine = _resolve_tts_engine(engine if isinstance(engine, str) else None)

            if resolved_engine == "kokoro" and self._kokoro is None:
                self._kokoro = _load_kokoro()
            return (
                speak(
                    agent.strip(),
                    text,
                    out,
                    voice_override=voice if isinstance(voice, str) else None,
                    speed_override=speed,
                    raw=raw,
                    engine=resolved_engine,
                    kokoro=self._kokoro,
                    piper_cache=self._piper_cache,
                ),
                False,
            )

        if command == "transcribe":
            input_path = self._pick(request, params, "input", "input_path", "audio", "path")
            if not isinstance(input_path, str) or not input_path.strip():
                raise EngineError("transcribe requires input")
            prompt = self._pick(request, params, "initial_prompt", "initialPrompt")
            if prompt is not None and not isinstance(prompt, str):
                raise EngineError("initial_prompt must be a string")
            if self._whisper is None:
                self._whisper = _load_whisper()
            return transcribe(input_path, whisper=self._whisper, initial_prompt=prompt), False

        raise EngineError(f"unknown command: {command}")


def serve_stdio() -> int:
    output = sys.stdout
    worker = StdioWorker()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        request_id: Any = None
        stop = False
        try:
            try:
                request = json.loads(line)
            except json.JSONDecodeError as error:
                raise EngineError(f"invalid JSON: {error}") from error
            if isinstance(request, dict):
                request_id = request.get("id")
            with contextlib.redirect_stdout(sys.stderr):
                response, stop = worker.handle(request)
        except Exception as error:  # noqa: BLE001 - keep worker alive on bad requests
            response = {"ok": False, "error": str(error)}
            stop = False

        if request_id is not None and "id" not in response:
            response = {"id": request_id, **response}
        output.write(json.dumps(response, ensure_ascii=False) + "\n")
        output.flush()
        if stop:
            break

    return 0


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="engine.py",
        description="OpenBio repo-local offline STT/TTS engine",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    status_parser = subparsers.add_parser(
        "status", help="Report local offline voice engine readiness as JSON"
    )
    status_parser.add_argument(
        "--engine",
        choices=TTS_ENGINES,
        default=None,
        help="TTS engine to report (default: OPENBIO_TTS_ENGINE or piper)",
    )

    speak_parser = subparsers.add_parser(
        "speak", help="Synthesize speech into a WAV (Piper 22.05 kHz default, Kokoro 24 kHz optional)"
    )
    speak_parser.add_argument("--agent", required=True, help="OpenBio Virtual Team agent ID")
    text_group = speak_parser.add_mutually_exclusive_group(required=True)
    text_group.add_argument("--text", help="Text to speak")
    text_group.add_argument("--text-file", dest="text_file", help="Read text to speak from a file")
    speak_parser.add_argument("--out", required=True, help="Output WAV path")
    speak_parser.add_argument("--voice", help="Override the registered voice (Piper model or Kokoro voice ID)")
    speak_parser.add_argument("--speed", type=float, help="Override synthesis speed (0.5-2.0)")
    speak_parser.add_argument("--raw", action="store_true", help="Bypass Markdown stripping")
    speak_parser.add_argument(
        "--engine",
        choices=TTS_ENGINES,
        default=None,
        help="TTS engine: piper (default) or kokoro",
    )

    transcribe_parser = subparsers.add_parser("transcribe", help="Transcribe an audio file locally")
    transcribe_parser.add_argument("--input", required=True, help="Input audio path")
    transcribe_parser.add_argument(
        "--initial-prompt",
        dest="initial_prompt",
        default=None,
        help="Domain glossary hint for faster-whisper (default: biotech/regulatory prompt)",
    )

    subparsers.add_parser("serve-stdio", help="Run persistent JSON-lines worker on stdin/stdout")
    return parser


def _emit(stream: Any, payload: dict[str, Any]) -> None:
    stream.write(json.dumps(payload, ensure_ascii=False) + "\n")
    stream.flush()


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.command == "serve-stdio":
        return serve_stdio()

    output = sys.stdout
    exit_code = 0
    try:
        with contextlib.redirect_stdout(sys.stderr):
            if args.command == "status":
                payload = get_status(args.engine)
            elif args.command == "speak":
                if args.text_file is not None:
                    text = Path(args.text_file).expanduser().read_text(encoding="utf-8")
                else:
                    text = args.text
                payload = speak(
                    args.agent,
                    text,
                    args.out,
                    voice_override=args.voice,
                    speed_override=args.speed,
                    raw=args.raw,
                    engine=args.engine,
                )
            elif args.command == "transcribe":
                payload = transcribe(args.input, initial_prompt=args.initial_prompt)
            else:
                raise EngineError(f"unknown command: {args.command}")
    except Exception as error:  # noqa: BLE001 - return structured JSON error
        payload = {"ok": False, "error": str(error)}
        exit_code = 1

    _emit(output, payload)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
