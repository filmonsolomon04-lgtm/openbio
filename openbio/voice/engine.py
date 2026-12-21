#!/usr/bin/env python3
"""OpenBio repo-local offline speech-to-text and text-to-speech engine (VT2.1).

Uses faster-whisper (base.en, INT8, CPU) for STT and kokoro-onnx (kokoro-v1.0.int8)
for TTS. Inference is strictly local: offline environment flags are forced and
models are loaded from openbio/voice/models/ with local_files_only=True.

CLI commands:
  status
  speak --agent <agentId> --text <text> --out <wav_path>
  transcribe --input <audio_path>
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
from pathlib import Path
from typing import Any

# Force offline behavior before any Hugging Face / faster-whisper imports occur.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_DATASETS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

VOICE_DIR = Path(__file__).resolve().parent
MODELS_DIR = VOICE_DIR / "models"
KOKORO_DIR = MODELS_DIR / "kokoro"
WHISPER_DIR = MODELS_DIR / "whisper"
KOKORO_MODEL = KOKORO_DIR / "kokoro-v1.0.int8.onnx"
KOKORO_VOICES = KOKORO_DIR / "voices-v1.0.bin"
VOICES_JSON = VOICE_DIR / "voices.json"

os.environ.setdefault("HF_HOME", str(MODELS_DIR / "hf"))

STT_MODEL_NAME = "base.en"
TTS_MODEL_NAME = "kokoro-v1.0.int8.onnx"
TTS_SAMPLE_RATE = 24000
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

    return {"voice": voice, "lang": lang, "speed": speed, "label": label.strip()}


def _load_registry() -> dict[str, dict[str, Any]]:
    raw = _read_registry()
    return {agent: _validate_entry(agent, entry) for agent, entry in raw.items()}


def _available_voices() -> list[str]:
    if not _nonempty_file(KOKORO_VOICES):
        return []
    import numpy as np

    with np.load(str(KOKORO_VOICES), allow_pickle=False) as archive:
        return sorted(archive.files)


def get_status() -> dict[str, Any]:
    missing: list[str] = []

    required_modules = ("faster_whisper", "kokoro_onnx", "soundfile", "numpy")
    missing_modules = [name for name in required_modules if importlib.util.find_spec(name) is None]
    for name in missing_modules:
        missing.append(f"python_package:{name}")

    stt_ready = _whisper_ready()
    if not stt_ready:
        missing.append("stt_model:base.en")

    kokoro_model_ok = _nonempty_file(KOKORO_MODEL)
    kokoro_voices_ok = _nonempty_file(KOKORO_VOICES)
    if not kokoro_model_ok:
        missing.append(f"tts_model:{KOKORO_MODEL.name}")
    if not kokoro_voices_ok:
        missing.append(f"tts_voices:{KOKORO_VOICES.name}")

    available: list[str] = []
    if kokoro_voices_ok:
        try:
            available = _available_voices()
            if not available:
                missing.append(f"tts_voices_empty:{KOKORO_VOICES.name}")
        except Exception as error:  # noqa: BLE001 - report model corruption in status
            missing.append(f"tts_voices_unreadable:{KOKORO_VOICES.name}:{error}")

    tts_ready = kokoro_model_ok and kokoro_voices_ok and bool(available)

    mapped_agents: list[str] = []
    try:
        raw = _read_registry()
        mapped_agents = list(raw.keys())
    except EngineError as error:
        missing.append(f"voices.json:{error}")
        raw = {}

    if raw:
        for agent in REQUIRED_AGENTS:
            if agent not in raw:
                missing.append(f"voices.json:missing_agent:{agent}")

        seen: dict[str, str] = {}
        for agent, entry in raw.items():
            try:
                normalized = _validate_entry(agent, entry)
            except EngineError as error:
                missing.append(f"voices.json:{error}")
                continue
            voice = normalized["voice"]
            if available and voice not in available:
                missing.append(f"voices.json:{agent}:voice_not_in_voices_bin:{voice}")
            if voice in seen:
                missing.append(f"voices.json:{agent}:duplicate_voice:{voice}:also:{seen[voice]}")
            else:
                seen[voice] = agent

    ok = bool(stt_ready and tts_ready and not missing)
    return {
        "ok": ok,
        "stt_ready": bool(stt_ready),
        "tts_ready": bool(tts_ready),
        "stt_model": STT_MODEL_NAME,
        "tts_model": TTS_MODEL_NAME,
        "voices_count": len(available),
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


def speak(
    agent: str,
    text: str,
    out: str,
    *,
    voice_override: str | None = None,
    speed_override: float | None = None,
    raw: bool = False,
    kokoro: Any | None = None,
) -> dict[str, Any]:
    started = time.perf_counter()

    registry = _load_registry()
    if agent not in registry:
        raise EngineError(f"unknown agent '{agent}' (expected one of: {', '.join(registry)})")
    entry = registry[agent]

    voice = voice_override.strip() if isinstance(voice_override, str) and voice_override.strip() else entry["voice"]
    lang = _lang_for_voice(voice, fallback=entry["lang"])
    speed = entry["speed"] if speed_override is None else float(speed_override)
    if not 0.5 <= speed <= 2.0:
        raise EngineError(f"speed must be between 0.5 and 2.0, got {speed}")
    if not text or not text.strip():
        raise EngineError("text must not be empty")

    if kokoro is None:
        kokoro = _load_kokoro()

    audio, sample_rate, _ = _synthesize(kokoro, text, voice, lang, speed, raw=raw)

    import soundfile as sf

    out_path = Path(out).expanduser()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_path), audio, sample_rate, format="WAV", subtype="PCM_16")

    elapsed = time.perf_counter() - started
    duration = len(audio) / float(sample_rate) if sample_rate else 0.0
    rtf = elapsed / duration if duration > 0 else 0.0
    return {
        "ok": True,
        "agent": agent,
        "voice": voice,
        "lang": lang,
        "duration_sec": round(duration, 3),
        "elapsed_sec": round(elapsed, 3),
        "rtf": round(rtf, 3),
        "out": str(out_path),
    }


def transcribe(audio_path: str, *, whisper: Any | None = None) -> dict[str, Any]:
    started = time.perf_counter()
    path = Path(audio_path).expanduser()
    if not path.is_file():
        raise EngineError(f"input audio not found: {path}")

    if whisper is None:
        whisper = _load_whisper()

    segment_iter, info = whisper.transcribe(
        str(path),
        language="en",
        beam_size=5,
        vad_filter=False,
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
            return get_status(), False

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

            if self._kokoro is None:
                self._kokoro = _load_kokoro()
            return (
                speak(
                    agent.strip(),
                    text,
                    out,
                    voice_override=voice if isinstance(voice, str) else None,
                    speed_override=speed,
                    raw=raw,
                    kokoro=self._kokoro,
                ),
                False,
            )

        if command == "transcribe":
            input_path = self._pick(request, params, "input", "input_path", "audio", "path")
            if not isinstance(input_path, str) or not input_path.strip():
                raise EngineError("transcribe requires input")
            if self._whisper is None:
                self._whisper = _load_whisper()
            return transcribe(input_path, whisper=self._whisper), False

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

    subparsers.add_parser("status", help="Report local offline voice engine readiness as JSON")

    speak_parser = subparsers.add_parser("speak", help="Synthesize speech into a 24 kHz WAV")
    speak_parser.add_argument("--agent", required=True, help="OpenBio Virtual Team agent ID")
    text_group = speak_parser.add_mutually_exclusive_group(required=True)
    text_group.add_argument("--text", help="Text to speak")
    text_group.add_argument("--text-file", dest="text_file", help="Read text to speak from a file")
    speak_parser.add_argument("--out", required=True, help="Output WAV path")
    speak_parser.add_argument("--voice", help="Override the registered Kokoro voice ID")
    speak_parser.add_argument("--speed", type=float, help="Override synthesis speed (0.5-2.0)")
    speak_parser.add_argument("--raw", action="store_true", help="Bypass Markdown stripping")

    transcribe_parser = subparsers.add_parser("transcribe", help="Transcribe an audio file locally")
    transcribe_parser.add_argument("--input", required=True, help="Input audio path")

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
                payload = get_status()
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
                )
            elif args.command == "transcribe":
                payload = transcribe(args.input)
            else:
                raise EngineError(f"unknown command: {args.command}")
    except Exception as error:  # noqa: BLE001 - return structured JSON error
        payload = {"ok": False, "error": str(error)}
        exit_code = 1

    _emit(output, payload)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
