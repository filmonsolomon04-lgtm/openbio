import { createSignal, type Accessor } from "solid-js"
import { pickRecorderMimeType, transcribeAudioBlob } from "./voice-client"

export type VadState = "off" | "listening" | "hearing" | "transcribing" | "paused_for_ai"

export type VadConfig = {
  speechThreshold: number
  minSpeechMs: number
  silenceMs: number
  shortSpeechThresholdMs: number
  shortSpeechSilenceMs: number
  maxUtteranceMs: number
}

export const DEFAULT_VAD_CONFIG: VadConfig = {
  speechThreshold: 0.025,
  minSpeechMs: 400,
  silenceMs: 1500,
  shortSpeechThresholdMs: 1200,
  shortSpeechSilenceMs: 2200,
  maxUtteranceMs: 45000,
}

export type VadEvent =
  | { type: "startCapture" }
  | {
      type: "commitCapture"
      reason: "silence" | "max-duration"
      speechMs: number
      durationMs: number
    }
  | {
      type: "discardCapture"
      reason: "too-short" | "paused"
      speechMs: number
      durationMs: number
    }

export type VadLevelEvaluation = {
  level: number
  isSpeech: boolean
}

export function evaluateVadLevel(
  level: number,
  config: Pick<VadConfig, "speechThreshold"> = DEFAULT_VAD_CONFIG,
): VadLevelEvaluation {
  const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0
  return {
    level: clamped,
    isSpeech: clamped >= config.speechThreshold,
  }
}

export type VadDetector = {
  getState: () => VadState
  startListening: () => void
  stop: () => void
  pauseForAi: () => VadEvent[]
  resumeListening: () => void
  processLevel: (level: number, nowMs: number) => VadEvent[]
}

export function createVadDetector(
  configOverrides: Partial<VadConfig> = {},
  onEvent?: (event: VadEvent) => void,
): VadDetector {
  const config: VadConfig = { ...DEFAULT_VAD_CONFIG, ...configOverrides }
  let current: VadState = "off"
  let captureStartedAt: number | null = null
  let lastSpeechAt: number | null = null
  let lastTimestamp: number | null = null
  let lastWasSpeech = false
  let speechMs = 0

  const resetCapture = () => {
    captureStartedAt = null
    lastSpeechAt = null
    lastTimestamp = null
    lastWasSpeech = false
    speechMs = 0
  }

  const emit = (events: VadEvent[], event: VadEvent) => {
    events.push(event)
    onEvent?.(event)
  }

  const finishCapture = (
    events: VadEvent[],
    reason: "silence" | "max-duration",
    nowMs: number,
  ) => {
    const durationMs = captureStartedAt === null ? 0 : Math.max(0, nowMs - captureStartedAt)
    const capturedSpeechMs = Math.max(0, Math.round(speechMs))
    if (capturedSpeechMs >= config.minSpeechMs) {
      current = "transcribing"
      emit(events, {
        type: "commitCapture",
        reason,
        speechMs: capturedSpeechMs,
        durationMs: Math.round(durationMs),
      })
    } else {
      current = "listening"
      emit(events, {
        type: "discardCapture",
        reason: "too-short",
        speechMs: capturedSpeechMs,
        durationMs: Math.round(durationMs),
      })
    }
    resetCapture()
  }

  const processLevel = (level: number, nowMs: number): VadEvent[] => {
    const events: VadEvent[] = []
    if (current !== "listening" && current !== "hearing") return events
    const timestamp = Number.isFinite(nowMs) ? nowMs : 0
    const { isSpeech } = evaluateVadLevel(level, config)

    if (current === "listening") {
      if (!isSpeech) return events
      current = "hearing"
      captureStartedAt = timestamp
      lastSpeechAt = timestamp
      lastTimestamp = timestamp
      lastWasSpeech = true
      speechMs = 0
      emit(events, { type: "startCapture" })
      return events
    }

    if (lastTimestamp !== null) {
      const delta = Math.max(0, timestamp - lastTimestamp)
      if (lastWasSpeech) speechMs += delta
    }

    if (isSpeech) {
      lastSpeechAt = timestamp
    }
    lastTimestamp = timestamp
    lastWasSpeech = isSpeech

    const elapsed = captureStartedAt === null ? 0 : Math.max(0, timestamp - captureStartedAt)
    if (elapsed >= config.maxUtteranceMs) {
      finishCapture(events, "max-duration", timestamp)
      return events
    }

    const effectiveSilenceMs =
      speechMs < config.shortSpeechThresholdMs ? config.shortSpeechSilenceMs : config.silenceMs
    if (!isSpeech && lastSpeechAt !== null && timestamp - lastSpeechAt >= effectiveSilenceMs) {
      finishCapture(events, "silence", timestamp)
      return events
    }

    return events
  }

  const pauseForAi = (): VadEvent[] => {
    const events: VadEvent[] = []
    if (current === "off") return events
    if (current === "hearing") {
      const durationMs = captureStartedAt === null ? 0 : Math.max(0, (lastTimestamp ?? captureStartedAt) - captureStartedAt)
      emit(events, {
        type: "discardCapture",
        reason: "paused",
        speechMs: Math.max(0, Math.round(speechMs)),
        durationMs: Math.round(durationMs),
      })
    }
    current = "paused_for_ai"
    resetCapture()
    return events
  }

  const resumeListening = () => {
    if (current === "off") return
    current = "listening"
    resetCapture()
  }

  const startListening = () => {
    current = "listening"
    resetCapture()
  }

  const stop = () => {
    current = "off"
    resetCapture()
  }

  return {
    getState: () => current,
    startListening,
    stop,
    pauseForAi,
    resumeListening,
    processLevel,
  }
}

export type HandsFreeNotice = "mic-denied" | "mic-unsupported" | "mic-error" | "transcribe-failed"

export type HandsFreeVoiceOptions = {
  onAutoSendTranscript: (text: string) => void | Promise<void>
  config?: Partial<VadConfig>
  prompt?: () => string | undefined
}

export type HandsFreeVoiceController = {
  micLevel: Accessor<number>
  state: Accessor<VadState>
  active: Accessor<boolean>
  notice: Accessor<HandsFreeNotice | null>
  start: () => Promise<boolean>
  stop: () => void
  pauseForAi: () => void
  resumeListening: () => void
  dismissNotice: () => void
}

type Capture = {
  recorder: MediaRecorder
  chunks: Blob[]
  mimeType: string | undefined
  discard: boolean
}

function clamp(value: number) {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function resolveAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof globalThis === "undefined") return undefined
  const candidate = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }
  return candidate.AudioContext ?? candidate.webkitAudioContext
}

function isAbortError(error: unknown) {
  return (
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  )
}

function isNotAllowedError(error: unknown) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "name" in error &&
      (error as { name?: unknown }).name === "NotAllowedError",
  )
}

function extensionForBlob(blob: Blob, mimeType: string | undefined) {
  const type = (blob.type || mimeType || "").toLowerCase()
  if (type.includes("ogg")) return "ogg"
  if (type.includes("mp4") || type.includes("m4a")) return "m4a"
  return "webm"
}

function stopStreamTracks(stream: MediaStream | null) {
  if (!stream) return
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        // Ignore already-stopped tracks.
      }
    }
  } catch {
    // Ignore malformed stream teardown.
  }
}

export function createHandsFreeVoiceController(options: HandsFreeVoiceOptions): HandsFreeVoiceController {
  const config: VadConfig = { ...DEFAULT_VAD_CONFIG, ...options.config }
  const [micLevel, setMicLevel] = createSignal(0)
  const [state, setState] = createSignal<VadState>("off")
  const [active, setActive] = createSignal(false)
  const [notice, setNotice] = createSignal<HandsFreeNotice | null>(null)

  let detector = createVadDetector(config)
  let stream: MediaStream | null = null
  let audioContext: AudioContext | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let analyser: AnalyserNode | null = null
  let samples: Uint8Array | null = null
  let rafId: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let currentCapture: Capture | null = null
  let transcribeAbort: AbortController | null = null
  let stopped = true
  let generation = 0

  const updateState = () => setState(detector.getState())

  const clearTimer = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId)
    if (timer !== null) clearTimeout(timer)
    rafId = null
    timer = null
  }

  const schedule = () => {
    if (stopped) return
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(tick)
      return
    }
    timer = setTimeout(tick, 50)
  }

  const stopRecorder = (discard: boolean) => {
    const capture = currentCapture
    if (!capture) return
    currentCapture = null
    capture.discard = discard
    if (discard) capture.chunks = []
    try {
      if (capture.recorder.state !== "inactive") capture.recorder.stop()
      else if (!discard) void finishCapture(capture)
    } catch {
      if (!discard) void finishCapture(capture)
    }
  }

  const startRecorder = () => {
    if (!stream || currentCapture) return
    const mimeType = pickRecorderMimeType()
    let recorder: MediaRecorder
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
    } catch {
      setNotice("mic-error")
      detector.resumeListening()
      updateState()
      return
    }
    const capture: Capture = { recorder, chunks: [], mimeType, discard: false }
    currentCapture = capture
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) capture.chunks.push(event.data)
    }
    recorder.onerror = () => {
      if (currentCapture === capture) currentCapture = null
      setNotice("mic-error")
      if (detector.getState() === "hearing" || detector.getState() === "transcribing") {
        detector.resumeListening()
        updateState()
      }
    }
    recorder.onstop = () => {
      if (capture.discard) return
      void finishCapture(capture)
    }
    try {
      recorder.start()
    } catch {
      if (currentCapture === capture) currentCapture = null
      setNotice("mic-error")
      detector.resumeListening()
      updateState()
    }
  }

  const finishCapture = async (capture: Capture) => {
    if (stopped) return
    const blob = new Blob(capture.chunks, {
      type: capture.recorder.mimeType || capture.mimeType || "audio/webm",
    })
    if (blob.size === 0) {
      if (detector.getState() === "transcribing") {
        detector.resumeListening()
        updateState()
      }
      return
    }
    const abort = new AbortController()
    transcribeAbort = abort
    try {
      const filename = `huddle-voice.${extensionForBlob(blob, capture.mimeType)}`
      const result = await transcribeAudioBlob(blob, filename, abort.signal, {
        prompt: options.prompt?.(),
      })
      if (stopped || abort.signal.aborted) return
      const text = (result.text ?? "").trim()
      if (detector.getState() === "transcribing") {
        detector.resumeListening()
        updateState()
      }
      if (!text) return
      try {
        await options.onAutoSendTranscript(text)
      } catch {
        if (!stopped && detector.getState() === "listening") {
          // Keep listening after a failed auto-send.
          updateState()
        }
      }
    } catch (error) {
      if (stopped || abort.signal.aborted || isAbortError(error)) return
      setNotice("transcribe-failed")
      if (detector.getState() === "transcribing") {
        detector.resumeListening()
        updateState()
      }
    } finally {
      if (transcribeAbort === abort) transcribeAbort = null
    }
  }

  const handleEvents = (events: readonly VadEvent[]) => {
    for (const event of events) {
      if (event.type === "startCapture") startRecorder()
      else if (event.type === "commitCapture") stopRecorder(false)
      else if (event.type === "discardCapture") stopRecorder(true)
    }
  }

  const readLevel = () => {
    if (!analyser || !samples) return 0
    try {
      analyser.getByteTimeDomainData(samples as Uint8Array<ArrayBuffer>)
      let sum = 0
      for (let index = 0; index < samples.length; index++) {
        const centered = (samples[index]! - 128) / 128
        sum += centered * centered
      }
      return clamp(Math.sqrt(sum / samples.length))
    } catch {
      return 0
    }
  }

  function tick() {
    if (stopped) return
    const timestamp = typeof performance !== "undefined" ? performance.now() : Date.now()
    const current = detector.getState()
    if (current === "listening" || current === "hearing") {
      const level = readLevel()
      setMicLevel(level)
      const events = detector.processLevel(level, timestamp)
      if (events.length > 0) handleEvents(events)
      updateState()
    } else {
      setMicLevel(0)
    }
    schedule()
  }

  const teardownAudio = () => {
    clearTimer()
    stopRecorder(true)
    transcribeAbort?.abort()
    transcribeAbort = null
    try {
      source?.disconnect()
    } catch {}
    try {
      analyser?.disconnect()
    } catch {}
    source = null
    analyser = null
    samples = null
    const context = audioContext
    audioContext = null
    if (context) {
      try {
        void context.close?.().catch(() => {})
      } catch {
        // Ignore already-closed audio contexts.
      }
    }
    stopStreamTracks(stream)
    stream = null
  }

  const stop = () => {
    generation += 1
    stopped = true
    setActive(false)
    setMicLevel(0)
    setNotice(null)
    teardownAudio()
    detector.stop()
    updateState()
  }

  const start = async () => {
    if (active()) return true
    const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined
    const ContextCtor = resolveAudioContextCtor()
    if (
      !mediaDevices ||
      typeof mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined" ||
      !ContextCtor
    ) {
      setNotice("mic-unsupported")
      return false
    }
    const currentGeneration = ++generation
    setNotice(null)
    try {
      const nextStream = await mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      if (currentGeneration !== generation) {
        stopStreamTracks(nextStream)
        return false
      }
      stream = nextStream
      const context = new ContextCtor()
      audioContext = context
      if (context.state === "suspended" && typeof context.resume === "function") {
        void context.resume().catch(() => {})
      }
      source = context.createMediaStreamSource(nextStream)
      analyser = context.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      samples = new Uint8Array(analyser.fftSize)
      detector = createVadDetector(config)
      detector.startListening()
      stopped = false
      setActive(true)
      updateState()
      schedule()
      return true
    } catch (error) {
      if (currentGeneration !== generation) return false
      teardownAudio()
      detector.stop()
      updateState()
      setActive(false)
      setNotice(isNotAllowedError(error) ? "mic-denied" : "mic-error")
      return false
    }
  }

  const pauseForAi = () => {
    if (!active()) return
    transcribeAbort?.abort()
    transcribeAbort = null
    const events = detector.pauseForAi()
    handleEvents(events)
    setMicLevel(0)
    updateState()
  }

  const resumeListening = () => {
    if (!active()) return
    detector.resumeListening()
    updateState()
  }

  const dismissNotice = () => setNotice(null)

  return {
    micLevel,
    state,
    active,
    notice,
    start,
    stop,
    pauseForAi,
    resumeListening,
    dismissNotice,
  }
}
