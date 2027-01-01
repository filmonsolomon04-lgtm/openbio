import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type VoiceAgent = {
  id: string;
  voice: string;
  lang: string;
  speed: number;
  label: string;
};

export type VoiceStatus = {
  ok: boolean;
  available: boolean;
  stt_ready: boolean;
  tts_ready: boolean;
  tts_engine: string;
  stt_model: string;
  tts_model: string;
  voices_count: number;
  mapped_agents: string[];
  missing: string[];
  reason?: string;
};

export type SpeakInput = {
  text: string;
  agentId?: string;
  voice?: string;
  speed?: number;
};

export type SpeakResult = {
  audio: Uint8Array;
  agent: string;
  voice: string;
  lang: string;
  duration_sec: number;
  elapsed_sec: number;
  rtf: number;
  cache: "hit" | "miss";
};

export type TranscribeSegment = {
  start: number;
  end: number;
  text: string;
};

export type TranscribeResult = {
  ok: true;
  text: string;
  language: string;
  duration_sec: number;
  elapsed_sec: number;
  rtf: number;
  segments: TranscribeSegment[];
};

export class VoiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceUnavailableError";
  }
}

export class VoiceRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceRequestError";
  }
}

const VOICE_DIR = import.meta.dir;
const ENGINE_PATH = path.join(VOICE_DIR, "engine.py");
const PYTHON_PATH = path.join(VOICE_DIR, ".venv", "bin", "python");
const VOICE_CACHE_DIR = process.env.OPENBIO_VOICE_CACHE_DIR
  ? path.resolve(process.env.OPENBIO_VOICE_CACHE_DIR)
  : undefined;
const MODELS_DIR = process.env.OPENBIO_VOICE_MODELS_DIR
  ? path.resolve(process.env.OPENBIO_VOICE_MODELS_DIR)
  : VOICE_CACHE_DIR
    ? path.join(VOICE_CACHE_DIR, "models")
    : path.join(VOICE_DIR, "models");
const TMP_DIR = process.env.OPENBIO_VOICE_TMP_DIR
  ? path.resolve(process.env.OPENBIO_VOICE_TMP_DIR)
  : VOICE_CACHE_DIR
    ? path.join(VOICE_CACHE_DIR, "tmp")
    : path.join(VOICE_DIR, "tmp");
const VOICES_JSON = path.join(VOICE_DIR, "voices.json");

const SAFE_AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".m4a", ".mp4", ".webm", ".ogg"]);
const MAX_CACHE_ENTRIES = 20;
const MAX_CACHE_BYTES = 25 * 1024 * 1024;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;

type CacheEntry = {
  audio: Uint8Array;
  agent: string;
  voice: string;
  lang: string;
  duration_sec: number;
};

type PendingRequest = {
  id: number;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
};

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function numberValue(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readVoiceRegistry(): VoiceAgent[] {
  const raw = JSON.parse(fs.readFileSync(VOICES_JSON, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("voices.json must be an object mapping agent IDs to voice entries");
  }
  return Object.entries(raw as Record<string, unknown>).map(([id, value]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`voices.json entry for ${id} must be an object`);
    }
    const entry = value as Record<string, unknown>;
    const voice = typeof entry.voice === "string" ? entry.voice : "";
    const lang = typeof entry.lang === "string" ? entry.lang : "";
    const speed = numberValue(entry.speed ?? 1.0);
    const label = typeof entry.label === "string" && entry.label ? entry.label : id;
    if (!voice || !lang) {
      throw new Error(`voices.json entry for ${id} is missing voice/lang`);
    }
    return { id, voice, lang, speed, label };
  });
}

export class VoiceWorkerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending: PendingRequest | null = null;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleMs: number;
  private closed = false;

  private readonly cache = new Map<string, CacheEntry>();
  private cacheBytes = 0;

  constructor() {
    const raw = process.env.OPENBIO_VOICE_IDLE_MS;
    const parsed = raw === undefined || raw === "" ? Number.NaN : Number(raw);
    this.idleMs = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_IDLE_MS;
  }

  private localUnavailableReason(): string | null {
    const missing: string[] = [];
    if (!fs.existsSync(PYTHON_PATH)) missing.push(`missing ${PYTHON_PATH}`);
    if (!fs.existsSync(ENGINE_PATH)) missing.push(`missing ${ENGINE_PATH}`);
    if (!fs.existsSync(VOICES_JSON)) missing.push(`missing ${VOICES_JSON}`);
    if (!fs.existsSync(MODELS_DIR)) {
      missing.push(`missing ${MODELS_DIR}`);
    } else {
      const engine = (process.env.OPENBIO_TTS_ENGINE || "piper").trim().toLowerCase();
      const ttsFiles =
        engine === "kokoro"
          ? [
              path.join(MODELS_DIR, "kokoro", "kokoro-v1.0.int8.onnx"),
              path.join(MODELS_DIR, "kokoro", "voices-v1.0.bin"),
            ]
          : [
              path.join(MODELS_DIR, "piper", "en_US-lessac-medium.onnx"),
              path.join(MODELS_DIR, "piper", "en_US-lessac-medium.onnx.json"),
            ];
      for (const file of [
        ...ttsFiles,
        path.join(MODELS_DIR, "whisper", "model.bin"),
        path.join(MODELS_DIR, "whisper", "config.json"),
        path.join(MODELS_DIR, "whisper", "tokenizer.json"),
      ]) {
        if (!fs.existsSync(file)) missing.push(`missing ${file}`);
      }
    }
    return missing.length ? missing.join("; ") : null;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || !this.proc || this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.enqueue(async () => {
        if (!this.proc || this.pending) return;
        await this.stopProcess("idle timeout");
      }).catch(() => {});
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private failPending(error: Error): void {
    const pending = this.pending;
    this.pending = null;
    pending?.reject(error);
  }

  private handleStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.proc !== child) return;
    this.stdoutBuffer += chunk;
    while (true) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        this.failPending(new VoiceRequestError(`Invalid JSON from voice worker: ${errorMessage(error)}`));
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.failPending(new VoiceRequestError("Invalid response object from voice worker"));
        continue;
      }

      const message = parsed as Record<string, unknown>;
      const pending = this.pending;
      if (!pending) continue;
      if (typeof message.id === "number" && message.id !== pending.id) {
        this.failPending(
          new VoiceRequestError(`Voice worker response ID mismatch: expected ${pending.id}, got ${message.id}`),
        );
        continue;
      }
      this.pending = null;
      pending.resolve(message);
    }
    if (this.stdoutBuffer.length > 1024 * 1024) {
      this.stdoutBuffer = "";
      this.failPending(new VoiceRequestError("Voice worker emitted an oversized malformed response"));
    }
  }

  private async ensureProcess(): Promise<ChildProcessWithoutNullStreams> {
    if (this.closed) throw new VoiceRequestError("Voice worker has been shut down");
    if (this.proc && this.proc.exitCode === null) {
      this.clearIdleTimer();
      return this.proc;
    }

    const unavailable = this.localUnavailableReason();
    if (unavailable) throw new VoiceUnavailableError(`Voice engine unavailable: ${unavailable}`);

    this.clearIdleTimer();
    const child = spawn(PYTHON_PATH, [ENGINE_PATH, "serve-stdio"], {
      cwd: VOICE_DIR,
      env: {
        ...process.env,
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        HF_DATASETS_OFFLINE: "1",
        HF_HUB_DISABLE_TELEMETRY: "1",
        HF_HOME: path.join(MODELS_DIR, "hf"),
        PYTHONUNBUFFERED: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc = child;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdout(child, chunk));
    child.stderr.on("data", (chunk: string) => {
      if (this.proc === child) this.stderrTail = (this.stderrTail + chunk).slice(-8000);
    });

    let booted = false;
    let settled = false;
    let resolveBoot: () => void = () => {};
    let rejectBoot: (error: Error) => void = () => {};
    const bootPromise = new Promise<void>((resolve, reject) => {
      resolveBoot = resolve;
      rejectBoot = reject;
    });

    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      booted = true;
      resolveBoot();
    });

    child.on("error", (error: Error) => {
      if (this.proc === child) {
        this.proc = null;
        this.clearIdleTimer();
      }
      const wrapped = new VoiceUnavailableError(`Voice worker error: ${error.message}`);
      if (!booted) {
        if (!settled) {
          settled = true;
          rejectBoot(wrapped);
        }
      } else {
        this.failPending(wrapped);
      }
    });

    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.clearIdleTimer();
      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-400)}` : "";
      const wrapped = new VoiceRequestError(
        `Voice worker exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${detail}`,
      );
      if (!booted) {
        if (!settled) {
          settled = true;
          rejectBoot(wrapped);
        }
      } else {
        this.failPending(wrapped);
      }
    });

    child.stdin.on("error", (error: Error) => {
      if (this.proc === child) {
        this.failPending(new VoiceRequestError(`Voice worker stdin error: ${error.message}`));
      }
    });

    try {
      await bootPromise;
      return child;
    } catch (error) {
      if (this.proc === child) {
        this.proc = null;
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      throw error;
    }
  }

  private async requestUnlocked<T>(command: string, fields: Record<string, unknown> = {}): Promise<T> {
    const child = await this.ensureProcess();
    if (this.closed || this.proc !== child) {
      throw new VoiceRequestError("Voice worker is not available");
    }

    this.clearIdleTimer();
    const id = ++this.nextId;
    const responsePromise = new Promise<unknown>((resolve, reject) => {
      this.pending = { id, resolve, reject };
    });

    try {
      child.stdin.write(JSON.stringify({ id, cmd: command, ...fields }) + "\n");
    } catch (error) {
      this.failPending(new VoiceRequestError(`Failed to write to voice worker: ${errorMessage(error)}`));
    }

    try {
      return (await responsePromise) as T;
    } finally {
      if (!this.pending) this.armIdleTimer();
    }
  }

  private async stopProcess(reason: string): Promise<void> {
    this.clearIdleTimer();
    const child = this.proc;
    this.proc = null;
    const pending = this.pending;
    this.pending = null;
    pending?.reject(new VoiceRequestError(`Voice worker stopped: ${reason}`));
    if (!child || child.exitCode !== null) return;

    await new Promise<void>((resolve) => {
      let finished = false;
      let forceTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (forceTimer !== null) clearTimeout(forceTimer);
        resolve();
      };
      child.once("exit", finish);
      forceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        setTimeout(finish, 100);
      }, 1500);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  }

  async getStatus(): Promise<VoiceStatus> {
    const unavailable = this.localUnavailableReason();
    if (unavailable) {
      return {
        ok: false,
        available: false,
        stt_ready: false,
        tts_ready: false,
        tts_engine: "piper",
        stt_model: "base.en",
        tts_model: "en_US-lessac-medium.onnx",
        voices_count: 0,
        mapped_agents: [],
        missing: [unavailable],
        reason: `Voice engine unavailable: ${unavailable}`,
      };
    }

    try {
      return await this.enqueue(async () => {
        if (this.closed) throw new VoiceRequestError("Voice worker has been shut down");
        const response = await this.requestUnlocked<Record<string, unknown>>("status");
        const sttReady = response.stt_ready === true;
        const ttsReady = response.tts_ready === true;
        const engineOk = response.ok === true;
        const available = engineOk && sttReady && ttsReady;
        const mappedAgents = Array.isArray(response.mapped_agents)
          ? response.mapped_agents.filter((item): item is string => typeof item === "string")
          : [];
        const missing = Array.isArray(response.missing)
          ? response.missing.map((item) => String(item))
          : [];
        const reason = available
          ? undefined
          : missing.length
            ? missing.join("; ")
            : "Voice engine is not ready";
        return {
          ok: engineOk,
          available,
          stt_ready: sttReady,
          tts_ready: ttsReady,
          tts_engine: typeof response.tts_engine === "string" ? response.tts_engine : "piper",
          stt_model: typeof response.stt_model === "string" ? response.stt_model : "base.en",
          tts_model:
            typeof response.tts_model === "string" ? response.tts_model : "en_US-lessac-medium.onnx",
          voices_count: numberValue(response.voices_count),
          mapped_agents: mappedAgents,
          missing,
          ...(reason ? { reason } : {}),
        };
      });
    } catch (error) {
      const reason = errorMessage(error);
      return {
        ok: false,
        available: false,
        stt_ready: false,
        tts_ready: false,
        tts_engine: "piper",
        stt_model: "base.en",
        tts_model: "en_US-lessac-medium.onnx",
        voices_count: 0,
        mapped_agents: [],
        missing: [reason],
        reason,
      };
    }
  }

  private cacheGet(key: string): CacheEntry | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private cacheSet(key: string, entry: CacheEntry): void {
    const existing = this.cache.get(key);
    if (existing) {
      this.cache.delete(key);
      this.cacheBytes -= existing.audio.byteLength;
    }
    const size = entry.audio.byteLength;
    if (size > MAX_CACHE_BYTES) return;
    this.cache.set(key, entry);
    this.cacheBytes += size;
    while (this.cache.size > MAX_CACHE_ENTRIES || this.cacheBytes > MAX_CACHE_BYTES) {
      const oldest = this.cache.keys().next();
      if (oldest.done || oldest.value === undefined) break;
      const value = this.cache.get(oldest.value);
      this.cache.delete(oldest.value);
      if (value) this.cacheBytes -= value.audio.byteLength;
    }
  }

  private cachedResult(entry: CacheEntry, startedAt: number): SpeakResult {
    const elapsed = round3(Math.max(0.001, (performance.now() - startedAt) / 1000));
    return {
      audio: entry.audio,
      agent: entry.agent,
      voice: entry.voice,
      lang: entry.lang,
      duration_sec: entry.duration_sec,
      elapsed_sec: elapsed,
      rtf: entry.duration_sec > 0 ? round3(elapsed / entry.duration_sec) : 0,
      cache: "hit",
    };
  }

  async speak(input: SpeakInput): Promise<SpeakResult> {
    const agentId = input.agentId?.trim() || "director";
    let registryEntry: VoiceAgent | undefined;
    try {
      registryEntry = readVoiceRegistry().find((entry) => entry.id === agentId);
    } catch {
      registryEntry = undefined;
    }
    const requestedVoice = input.voice?.trim();
    const effectiveVoice = requestedVoice || registryEntry?.voice || "";
    const effectiveSpeed = input.speed ?? registryEntry?.speed ?? 1.0;
    const cacheKey = JSON.stringify([agentId, effectiveVoice, effectiveSpeed, input.text]);

    const startedAt = performance.now();
    const cached = this.cacheGet(cacheKey);
    if (cached) return this.cachedResult(cached, startedAt);

    return this.enqueue(async () => {
      const recheckedAt = performance.now();
      const rechecked = this.cacheGet(cacheKey);
      if (rechecked) return this.cachedResult(rechecked, recheckedAt);

      const unavailable = this.localUnavailableReason();
      if (unavailable) throw new VoiceUnavailableError(`Voice engine unavailable: ${unavailable}`);

      fs.mkdirSync(TMP_DIR, { recursive: true });
      const outPath = path.join(TMP_DIR, `tts-${randomUUID()}.wav`);
      try {
        const fields: Record<string, unknown> = {
          agent: agentId,
          text: input.text,
          out: outPath,
        };
        if (requestedVoice) fields.voice = requestedVoice;
        if (input.speed !== undefined) fields.speed = input.speed;

        const response = await this.requestUnlocked<Record<string, unknown>>("speak", fields);
        if (response.ok !== true) {
          throw new VoiceRequestError(
            typeof response.error === "string" ? response.error : "Voice synthesis failed",
          );
        }

        const audio = new Uint8Array(fs.readFileSync(outPath));
        if (audio.byteLength === 0) throw new VoiceRequestError("Voice synthesis produced an empty WAV file");

        const result: SpeakResult = {
          audio,
          agent: typeof response.agent === "string" ? response.agent : agentId,
          voice: typeof response.voice === "string" ? response.voice : effectiveVoice,
          lang:
            typeof response.lang === "string"
              ? response.lang
              : (registryEntry?.lang ?? "en-us"),
          duration_sec: numberValue(response.duration_sec),
          elapsed_sec: numberValue(response.elapsed_sec),
          rtf: numberValue(response.rtf),
          cache: "miss",
        };
        this.cacheSet(cacheKey, {
          audio,
          agent: result.agent,
          voice: result.voice,
          lang: result.lang,
          duration_sec: result.duration_sec,
        });
        return result;
      } finally {
        try {
          fs.rmSync(outPath, { force: true });
        } catch {}
      }
    });
  }

  async transcribeAudio(data: Uint8Array, extension: string, prompt?: string): Promise<TranscribeResult> {
    const normalizedExtension = extension.toLowerCase();
    if (!SAFE_AUDIO_EXTENSIONS.has(normalizedExtension)) {
      throw new VoiceRequestError(`Unsupported audio extension: ${extension}`);
    }

    return this.enqueue(async () => {
      if (this.closed) throw new VoiceRequestError("Voice worker has been shut down");
      const unavailable = this.localUnavailableReason();
      if (unavailable) throw new VoiceUnavailableError(`Voice engine unavailable: ${unavailable}`);

      fs.mkdirSync(TMP_DIR, { recursive: true });
      const inputPath = path.join(TMP_DIR, `stt-${randomUUID()}${normalizedExtension}`);
      try {
        fs.writeFileSync(inputPath, data);
        const fields: Record<string, unknown> = { input: inputPath };
        const initialPrompt = typeof prompt === "string" ? prompt.trim() : "";
        if (initialPrompt) fields.initial_prompt = initialPrompt;
        const response = await this.requestUnlocked<Record<string, unknown>>("transcribe", fields);
        if (response.ok !== true) {
          throw new VoiceRequestError(
            typeof response.error === "string" ? response.error : "Voice transcription failed",
          );
        }

        const rawSegments = Array.isArray(response.segments) ? response.segments : [];
        const segments: TranscribeSegment[] = [];
        for (const item of rawSegments) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const segment = item as Record<string, unknown>;
          segments.push({
            start: numberValue(segment.start),
            end: numberValue(segment.end),
            text: typeof segment.text === "string" ? segment.text : "",
          });
        }

        return {
          ok: true,
          text: typeof response.text === "string" ? response.text : "",
          language: typeof response.language === "string" ? response.language : "en",
          duration_sec: numberValue(response.duration_sec),
          elapsed_sec: numberValue(response.elapsed_sec),
          rtf: numberValue(response.rtf),
          segments,
        };
      } finally {
        try {
          fs.rmSync(inputPath, { force: true });
        } catch {}
      }
    });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await this.stopProcess("shutdown");
  }

  killSync(): void {
    const child = this.proc;
    this.proc = null;
    this.clearIdleTimer();
    if (!child) return;
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

export const voiceWorker = new VoiceWorkerClient();

function installProcessHooks(client: VoiceWorkerClient): void {
  let exiting = false;
  const onSignal = () => {
    if (exiting) return;
    exiting = true;
    void client
      .shutdown()
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.on("beforeExit", () => {
    void client.shutdown().catch(() => {});
  });
  process.on("exit", () => {
    client.killSync();
  });
}

installProcessHooks(voiceWorker);

export default voiceWorker;
