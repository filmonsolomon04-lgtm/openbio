import { createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { isVirtualTeamAgent } from "./virtual-team"
import {
  cleanTextForSpeech,
  fetchSpeechAudio,
  fetchVoiceStatus,
  splitSpeechChunks,
  type FetchSpeechParams,
  type VoiceStatus,
} from "./voice-client"

export type PlaybackPhase = "idle" | "loading" | "playing"

export const AUTO_SPEAK_STORAGE_KEY = "openbio.voice.autoSpeak"
export const AUTO_SEND_STORAGE_KEY = "openbio.voice.autoSend"
export const AUTO_SPEAK_BLOCKED_NOTICE = "Auto-speak was blocked by the browser — click Listen to play."

export type AutoSpeakMode = "agent" | "plan" | "chat"

export function autoSpeakAgentIdFor(mode: AutoSpeakMode, agent?: string): string | undefined {
  if (mode === "plan") return isVirtualTeamAgent(agent) ? agent : undefined
  if (mode === "chat") return agent === "chat" ? "chat" : undefined
  return undefined
}

export type VoiceState = {
  status: VoiceStatus | null
  statusLoading: boolean
  statusError: string | null
  activeKey: string | null
  playbackPhase: PlaybackPhase
  playbackError: string | null
  autoSpeak: boolean
  autoSend: boolean
  autoplayNotice: string | null
}

function isAutoplayNotAllowedError(error: unknown) {
  return Boolean(error && typeof error === "object" && "name" in error && (error as { name?: unknown }).name === "NotAllowedError")
}

function readAutoSpeakPreference() {
  try {
    if (typeof localStorage === "undefined") return false
    const raw = localStorage.getItem(AUTO_SPEAK_STORAGE_KEY)
    return raw === "true" || raw === "1"
  } catch {
    return false
  }
}

function writeAutoSpeakPreference(enabled: boolean) {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(AUTO_SPEAK_STORAGE_KEY, String(enabled))
  } catch {
    // Storage can be unavailable or blocked; keep the in-memory preference.
  }
}

function readAutoSendPreference() {
  try {
    if (typeof localStorage === "undefined") return true
    const raw = localStorage.getItem(AUTO_SEND_STORAGE_KEY)
    if (raw === null) return true
    return raw !== "false" && raw !== "0"
  } catch {
    return true
  }
}

function writeAutoSendPreference(enabled: boolean) {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(AUTO_SEND_STORAGE_KEY, String(enabled))
  } catch {
    // Storage can be unavailable or blocked; keep the in-memory preference.
  }
}

export type AutoSpeakTrackerMessage = string | { id: string }

export type AutoSpeakClaimInput = {
  sessionID: string
  messageID: string
  completed: boolean
  text: string
}

export function createAutoSpeakTracker() {
  const primed = new Set<string>()
  const historical = new Map<string, Set<string>>()
  const spoken = new Map<string, Set<string>>()
  const last = new Map<string, string>()

  return {
    prime(sessionID: string, messages: readonly AutoSpeakTrackerMessage[]) {
      if (!sessionID || primed.has(sessionID)) return
      primed.add(sessionID)
      historical.set(
        sessionID,
        new Set(messages.map((message) => (typeof message === "string" ? message : message.id))),
      )
    },
    isPrimed(sessionID: string) {
      return primed.has(sessionID)
    },
    isHistorical(sessionID: string, messageID: string) {
      return historical.get(sessionID)?.has(messageID) ?? false
    },
    ignore(sessionID: string, messageID: string) {
      if (!sessionID || !messageID) return
      if (!primed.has(sessionID)) {
        primed.add(sessionID)
        historical.set(sessionID, new Set())
      }
      historical.get(sessionID)!.add(messageID)
    },
    claim(input: AutoSpeakClaimInput): boolean {
      if (!input.sessionID || !input.messageID) return false
      if (!input.completed || !input.text.trim()) return false
      if (!primed.has(input.sessionID)) {
        primed.add(input.sessionID)
        historical.set(input.sessionID, new Set())
      }
      if (historical.get(input.sessionID)?.has(input.messageID)) return false
      const already = spoken.get(input.sessionID) ?? new Set<string>()
      if (already.has(input.messageID) || last.get(input.sessionID) === input.messageID) return false
      already.add(input.messageID)
      spoken.set(input.sessionID, already)
      last.set(input.sessionID, input.messageID)
      return true
    },
    lastSpoken(sessionID: string) {
      return last.get(sessionID) ?? null
    },
    reset(sessionID?: string) {
      if (sessionID) {
        primed.delete(sessionID)
        historical.delete(sessionID)
        spoken.delete(sessionID)
        last.delete(sessionID)
        return
      }
      primed.clear()
      historical.clear()
      spoken.clear()
      last.clear()
    },
  }
}

export type SpeechAudioElement = {
  src: string
  onended: (() => void) | null
  onerror: (() => void) | null
  currentTime: number
  play: () => Promise<void> | void
  pause: () => void
}

export type VoiceControllerDeps = {
  fetchSpeechAudio: (params: FetchSpeechParams, signal?: AbortSignal) => Promise<Blob>
  fetchVoiceStatus: (signal?: AbortSignal) => Promise<VoiceStatus>
  createAudio: (url: string) => SpeechAudioElement
  createObjectURL: (blob: Blob) => string
  revokeObjectURL: (url: string) => void
}

export type SpeakMessageInput = {
  key: string
  agentId?: string
  text: string
  firstMaxChars?: number
}

type StreamingControl = {
  chunks: string[]
  finished: boolean
  waiters: Set<() => void>
  playingIndex: number | null
  notify: () => void
}

type ActiveSession = {
  key: string
  abort: AbortController
  urls: Set<string>
  audio: SpeechAudioElement | null
  cancelCurrent: ((error?: unknown) => void) | null
  stopped: boolean
  stream?: StreamingControl
}

export type StreamingSpeechInput = {
  key: string
  agentId?: string
  firstMaxChars?: number
  nextMaxChars?: number
}

export type StreamingSpeechHandle = {
  key: string
  pushText: (text: string) => void
  finish: () => void
  cancel: () => void
  done: Promise<void>
}

function makeAbortError() {
  if (typeof DOMException !== "undefined") return new DOMException("Playback stopped", "AbortError")
  const error = new Error("Playback stopped")
  error.name = "AbortError"
  return error
}

function isAbortError(error: unknown) {
  return (
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  )
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

const defaultDeps: VoiceControllerDeps = {
  fetchSpeechAudio,
  fetchVoiceStatus,
  createAudio: (url) => new Audio(url) as unknown as SpeechAudioElement,
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
}

type AudioMeter = {
  stop: () => void
}

let sharedAudioContext: AudioContext | null = null

function resolveAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof globalThis === "undefined") return undefined
  const candidate = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }
  return candidate.AudioContext ?? candidate.webkitAudioContext
}

function getSharedAudioContext(ctor: typeof AudioContext): AudioContext | undefined {
  try {
    if (!sharedAudioContext || sharedAudioContext.state === "closed") {
      sharedAudioContext = new ctor()
    }
    const context = sharedAudioContext
    if (context.state === "suspended" && typeof context.resume === "function") {
      void context.resume().catch(() => {})
    }
    return context
  } catch {
    sharedAudioContext = null
    return undefined
  }
}

function clampLevel(value: number) {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

export function syntheticSpeechLevel(elapsedMs: number) {
  const time = Math.max(0, elapsedMs)
  const syllable = Math.abs(Math.sin(time * 0.0125) * Math.sin(time * 0.0057 + 0.9))
  const inflection = 0.55 + 0.45 * Math.sin(time * 0.0023 + 0.4)
  return clampLevel(0.1 + 0.62 * syllable * inflection)
}

function createAudioMeter(
  audio: SpeechAudioElement,
  setLevel: (level: number) => void,
): AudioMeter {
  let stopped = false
  let frame: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let source: MediaElementAudioSourceNode | null = null
  let analyser: AnalyserNode | null = null
  let samples: Uint8Array | null = null
  let hasSignal = false
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now()

  try {
    const Ctor = resolveAudioContextCtor()
    if (Ctor && typeof audio === "object" && audio !== null) {
      const context = getSharedAudioContext(Ctor)
      if (context) {
        source = context.createMediaElementSource(audio as unknown as HTMLMediaElement)
        analyser = context.createAnalyser()
        analyser.fftSize = 256
        analyser.smoothingTimeConstant = 0.65
        source.connect(analyser)
        analyser.connect(context.destination)
        samples = new Uint8Array(analyser.fftSize)
      }
    }
  } catch {
    try {
      source?.disconnect()
    } catch {}
    try {
      analyser?.disconnect()
    } catch {}
    source = null
    analyser = null
    samples = null
  }

  const readAnalyserLevel = () => {
    if (!analyser || !samples) return 0
    try {
      analyser.getByteTimeDomainData(samples as Uint8Array<ArrayBuffer>)
      let sum = 0
      for (let index = 0; index < samples.length; index++) {
        const centered = (samples[index]! - 128) / 128
        sum += centered * centered
      }
      const rms = Math.sqrt(sum / samples.length)
      return clampLevel(rms * 3.4)
    } catch {
      return 0
    }
  }

  const elapsed = () => (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt

  const tick = () => {
    if (stopped) return
    const synthetic = syntheticSpeechLevel(elapsed())
    const measured = analyser ? readAnalyserLevel() : 0
    if (measured > 0.025) hasSignal = true
    setLevel(analyser && hasSignal ? measured : synthetic)
    schedule()
  }

  const schedule = () => {
    if (stopped) return
    if (typeof requestAnimationFrame === "function") {
      frame = requestAnimationFrame(tick)
      return
    }
    timer = setTimeout(tick, 50)
  }

  schedule()

  return {
    stop() {
      if (stopped) return
      stopped = true
      if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame)
      if (timer !== null) clearTimeout(timer)
      frame = null
      timer = null
      try {
        source?.disconnect()
      } catch {}
      try {
        analyser?.disconnect()
      } catch {}
      source = null
      analyser = null
      samples = null
      setLevel(0)
    },
  }
}

export function createVoiceController(overrides: Partial<VoiceControllerDeps> = {}) {
  const deps: VoiceControllerDeps = { ...defaultDeps, ...overrides }
  const [audioLevel, setAudioLevel] = createSignal(0)
  const [activeAgent, setActiveAgent] = createSignal<string | null>(null)
  let levelMeter: AudioMeter | null = null
  const [state, setState] = createStore<VoiceState>({
    status: null,
    statusLoading: false,
    statusError: null,
    activeKey: null,
    playbackPhase: "idle",
    playbackError: null,
    autoSpeak: readAutoSpeakPreference(),
    autoSend: readAutoSendPreference(),
    autoplayNotice: null,
  })

  let statusRequest: Promise<VoiceStatus> | null = null
  let session: ActiveSession | null = null

  function stopLevelMeter() {
    const current = levelMeter
    levelMeter = null
    current?.stop()
    setAudioLevel(0)
  }

  function startLevelMeter(audio: SpeechAudioElement) {
    stopLevelMeter()
    levelMeter = createAudioMeter(audio, (level) => {
      if (levelMeter) setAudioLevel(level)
    })
  }

  function setAutoSpeak(enabled: boolean) {
    const next = Boolean(enabled)
    setState("autoSpeak", next)
    writeAutoSpeakPreference(next)
  }

  function setAutoSend(enabled: boolean) {
    const next = Boolean(enabled)
    setState("autoSend", next)
    writeAutoSendPreference(next)
  }

  function dismissAutoplayNotice() {
    setState("autoplayNotice", null)
  }

  function unavailableStatus(reason: string): VoiceStatus {
    return {
      ok: false,
      available: false,
      stt_ready: false,
      tts_ready: false,
      max_upload_bytes: 0,
      max_speak_chars: 0,
      voices: [],
      reason,
    }
  }

  function ensureVoiceStatus(force = false): Promise<VoiceStatus> {
    if (!force && state.status) return Promise.resolve(state.status)
    if (!force && statusRequest) return statusRequest

    setState("statusLoading", true)
    setState("statusError", null)
    const request: Promise<VoiceStatus> = deps
      .fetchVoiceStatus()
      .then((status) => {
        setState("status", status)
        setState("statusLoading", false)
        return status
      })
      .catch((error) => {
        const reason = errorMessage(error)
        const status = unavailableStatus(reason)
        setState("status", status)
        setState("statusError", reason)
        setState("statusLoading", false)
        return status
      })
      .finally(() => {
        if (statusRequest === request) statusRequest = null
      })
    statusRequest = request
    return request
  }

  function releaseUrls(active: ActiveSession) {
    for (const url of active.urls) {
      try {
        deps.revokeObjectURL(url)
      } catch {
        // Ignore already-invalidated object URLs.
      }
    }
    active.urls.clear()
  }

  function notifyStream(active: ActiveSession) {
    const stream = active.stream
    if (!stream) return
    const waiters = [...stream.waiters]
    stream.waiters.clear()
    for (const wake of waiters) wake()
  }

  function disposeSession(active: ActiveSession) {
    active.stopped = true
    notifyStream(active)
    const audio = active.audio
    active.audio = null
    const cancel = active.cancelCurrent
    active.cancelCurrent = null
    try {
      active.abort.abort()
    } catch {
      // Ignore already-aborted signals.
    }
    cancel?.(makeAbortError())
    if (audio) {
      audio.onended = null
      audio.onerror = null
      try {
        audio.pause()
        audio.currentTime = 0
      } catch {
        // Ignore media teardown errors.
      }
    }
    releaseUrls(active)
  }

  function stopSpeaking() {
    const current = session
    session = null
    if (current) disposeSession(current)
    stopLevelMeter()
    setActiveAgent(null)
    setState("activeKey", null)
    setState("playbackPhase", "idle")
    setState("playbackError", null)
  }

  function speakMessage(input: SpeakMessageInput): Promise<void> {
    stopSpeaking()
    setState("autoplayNotice", null)
    setActiveAgent(input.agentId ?? null)

    const cleaned = cleanTextForSpeech(input.text)
    const chunks = input.firstMaxChars
      ? splitSpeechChunks(cleaned, { firstMaxChars: input.firstMaxChars })
      : splitSpeechChunks(cleaned)
    if (chunks.length === 0) {
      stopLevelMeter()
      setActiveAgent(null)
      setState("activeKey", input.key)
      setState("playbackPhase", "idle")
      setState("playbackError", "No speakable text")
      return Promise.resolve()
    }

    const active: ActiveSession = {
      key: input.key,
      abort: new AbortController(),
      urls: new Set<string>(),
      audio: null,
      cancelCurrent: null,
      stopped: false,
    }
    session = active
    setState("activeKey", input.key)
    setState("playbackPhase", "loading")
    setState("playbackError", null)

    const isCurrent = () => session === active && !active.stopped
    const chunkPromises = new Map<number, Promise<string>>()

    const loadChunk = (index: number) => {
      let promise = chunkPromises.get(index)
      if (!promise) {
        promise = deps
          .fetchSpeechAudio({ text: chunks[index]!, agentId: input.agentId }, active.abort.signal)
          .then((blob) => {
            if (!isCurrent()) throw makeAbortError()
            const url = deps.createObjectURL(blob)
            active.urls.add(url)
            return url
          })
        chunkPromises.set(index, promise)
      }
      return promise
    }

    const run = (async () => {
      try {
        const firstUrl = await loadChunk(0)
        if (!isCurrent()) return

        for (let index = 0; index < chunks.length; index++) {
          if (!isCurrent()) return
          const url = index === 0 ? firstUrl : await loadChunk(index)
          if (!isCurrent()) return

          const audio = deps.createAudio(url)
          active.audio = audio

          await new Promise<void>((resolve, reject) => {
            let settled = false
            const settle = (error?: unknown) => {
              if (settled) return
              settled = true
              active.cancelCurrent = null
              audio.onended = null
              audio.onerror = null
              if (active.audio === audio) {
                active.audio = null
                stopLevelMeter()
              }
              if (error) reject(error)
              else resolve()
            }
            active.cancelCurrent = (error?: unknown) => settle(error ?? makeAbortError())
            audio.onended = () => settle()
            audio.onerror = () => settle(new Error("Audio playback failed"))

            const startPrefetch = () => {
              if (index + 1 >= chunks.length) return
              const next = loadChunk(index + 1)
              next.catch(() => {})
            }

            const onStarted = () => {
              if (!isCurrent()) return
              setState("playbackPhase", "playing")
              startLevelMeter(audio)
              startPrefetch()
            }

            let playResult: Promise<void> | void
            try {
              playResult = audio.play()
            } catch (error) {
              settle(error)
              return
            }
            if (playResult && typeof playResult.then === "function") {
              playResult.then(onStarted, (error) => {
                if (!isCurrent() || isAbortError(error)) settle(makeAbortError())
                else settle(error)
              })
            } else {
              onStarted()
            }
          })

          if (!isCurrent()) return
          if (active.urls.delete(url)) {
            try {
              deps.revokeObjectURL(url)
            } catch {
              // Ignore already-invalidated object URLs.
            }
          }
        }

        if (isCurrent()) {
          session = null
          active.stopped = false
          stopLevelMeter()
          setActiveAgent(null)
          setState("activeKey", null)
          setState("playbackPhase", "idle")
          setState("playbackError", null)
          releaseUrls(active)
        }
      } catch (error) {
        if (!isCurrent() || active.stopped || isAbortError(error)) return
        const blocked = isAutoplayNotAllowedError(error)
        const message = blocked ? AUTO_SPEAK_BLOCKED_NOTICE : errorMessage(error)
        session = null
        active.stopped = true
        active.cancelCurrent = null
        active.audio = null
        stopLevelMeter()
        setActiveAgent(null)
        try {
          active.abort.abort()
        } catch {
          // Ignore already-aborted signals.
        }
        releaseUrls(active)
        setState("activeKey", null)
        setState("playbackPhase", "idle")
        setState("playbackError", message)
        if (blocked) setState("autoplayNotice", AUTO_SPEAK_BLOCKED_NOTICE)
      }
    })()

    return run
  }

  function speakStreamingMessage(input: StreamingSpeechInput): StreamingSpeechHandle {
    stopSpeaking()
    setState("autoplayNotice", null)
    setActiveAgent(input.agentId ?? null)

    const active: ActiveSession = {
      key: input.key,
      abort: new AbortController(),
      urls: new Set<string>(),
      audio: null,
      cancelCurrent: null,
      stopped: false,
    }
    const stream: StreamingControl = {
      chunks: [],
      finished: false,
      waiters: new Set(),
      playingIndex: null,
      notify: () => {},
    }
    stream.notify = () => notifyStream(active)
    active.stream = stream
    session = active
    setState("activeKey", input.key)
    setState("playbackPhase", "loading")
    setState("playbackError", null)

    const isCurrent = () => session === active && !active.stopped
    const chunkPromises = new Map<number, Promise<string>>()

    const loadChunk = (index: number) => {
      let promise = chunkPromises.get(index)
      if (!promise) {
        const text = stream.chunks[index] ?? ""
        promise = deps
          .fetchSpeechAudio({ text, agentId: input.agentId }, active.abort.signal)
          .then((blob) => {
            if (!isCurrent()) throw makeAbortError()
            const url = deps.createObjectURL(blob)
            active.urls.add(url)
            return url
          })
        chunkPromises.set(index, promise)
      }
      return promise
    }

    const prefetchNextChunk = () => {
      const playing = stream.playingIndex
      if (playing === null) return
      const nextIndex = playing + 1
      if (nextIndex >= stream.chunks.length) return
      loadChunk(nextIndex).catch(() => {})
    }

    const run = (async () => {
      try {
        let index = 0
        while (true) {
          if (!isCurrent()) return
          if (index >= stream.chunks.length) {
            if (stream.finished) break
            await new Promise<void>((resolve) => {
              if (!isCurrent() || stream.finished || index < stream.chunks.length) {
                resolve()
                return
              }
              stream.waiters.add(resolve)
            })
            if (!isCurrent()) return
            continue
          }
          const url = await loadChunk(index)
          if (!isCurrent()) return

          const audio = deps.createAudio(url)
          active.audio = audio
          stream.playingIndex = index
          active.cancelCurrent = null

          await new Promise<void>((resolve, reject) => {
            let settled = false
            const settle = (error?: unknown) => {
              if (settled) return
              settled = true
              active.cancelCurrent = null
              audio.onended = null
              audio.onerror = null
              if (active.audio === audio) {
                active.audio = null
                stopLevelMeter()
              }
              if (error) reject(error)
              else resolve()
            }
            active.cancelCurrent = (error?: unknown) => settle(error ?? makeAbortError())
            audio.onended = () => settle()
            audio.onerror = () => settle(new Error("Audio playback failed"))

            const onStarted = () => {
              if (!isCurrent()) return
              setState("playbackPhase", "playing")
              startLevelMeter(audio)
              prefetchNextChunk()
            }

            let playResult: Promise<void> | void
            try {
              playResult = audio.play()
            } catch (error) {
              settle(error)
              return
            }
            if (playResult && typeof playResult.then === "function") {
              playResult.then(onStarted, (error) => {
                if (!isCurrent() || isAbortError(error)) settle(makeAbortError())
                else settle(error)
              })
            } else {
              onStarted()
            }
          })

          if (!isCurrent()) return
          stream.playingIndex = null
          if (active.urls.delete(url)) {
            try {
              deps.revokeObjectURL(url)
            } catch {
              // Ignore already-invalidated object URLs.
            }
          }
          index++
        }

        if (isCurrent() && stream.chunks.length === 0) {
          session = null
          active.stopped = false
          stopLevelMeter()
          setActiveAgent(null)
          setState("activeKey", null)
          setState("playbackPhase", "idle")
          setState("playbackError", "No speakable text")
          releaseUrls(active)
          return
        }

        if (isCurrent()) {
          session = null
          active.stopped = false
          stopLevelMeter()
          setActiveAgent(null)
          setState("activeKey", null)
          setState("playbackPhase", "idle")
          setState("playbackError", null)
          releaseUrls(active)
        }
      } catch (error) {
        notifyStream(active)
        if (!isCurrent() || active.stopped || isAbortError(error)) return
        const blocked = isAutoplayNotAllowedError(error)
        const message = blocked ? AUTO_SPEAK_BLOCKED_NOTICE : errorMessage(error)
        session = null
        active.stopped = true
        active.cancelCurrent = null
        active.audio = null
        stopLevelMeter()
        setActiveAgent(null)
        try {
          active.abort.abort()
        } catch {
          // Ignore already-aborted signals.
        }
        releaseUrls(active)
        setState("activeKey", null)
        setState("playbackPhase", "idle")
        setState("playbackError", message)
        if (blocked) setState("autoplayNotice", AUTO_SPEAK_BLOCKED_NOTICE)
      }
    })()

    return {
      key: input.key,
      pushText(text: string) {
        if (!isCurrent() || stream.finished) return
        const cleaned = cleanTextForSpeech(text)
        if (!cleaned) return
        const chunkOptions =
          stream.chunks.length === 0
            ? {
                firstMaxChars: input.firstMaxChars ?? 180,
                nextMaxChars: input.nextMaxChars ?? 320,
              }
            : {
                firstMaxChars: input.nextMaxChars ?? 320,
                nextMaxChars: input.nextMaxChars ?? 320,
              }
        const nextChunks = splitSpeechChunks(cleaned, chunkOptions)
        if (nextChunks.length === 0) return
        stream.chunks.push(...nextChunks)
        prefetchNextChunk()
        notifyStream(active)
      },
      finish() {
        if (stream.finished) return
        stream.finished = true
        notifyStream(active)
      },
      cancel() {
        if (session === active) {
          stopSpeaking()
          return
        }
        active.abort.abort()
        notifyStream(active)
      },
      done: run,
    }
  }

  return {
    state,
    activeAudioLevel: audioLevel,
    activeAgentId: activeAgent,
    ensureVoiceStatus,
    speakMessage,
    speakStreamingMessage,
    stopSpeaking,
    setAutoSpeak,
    setAutoSend,
    dismissAutoplayNotice,
  }
}

const voiceController = createVoiceController()

export const voiceState = voiceController.state
export const voiceStore = voiceState
export const activeAudioLevel = voiceController.activeAudioLevel
export const activeAgentId = voiceController.activeAgentId
export const autoSpeak = () => voiceState.autoSpeak
export const setAutoSpeak = voiceController.setAutoSpeak
export const autoSend = () => voiceState.autoSend
export const setAutoSend = voiceController.setAutoSend
export const ensureVoiceStatus = voiceController.ensureVoiceStatus
export const speakMessage = voiceController.speakMessage
export const speakStreamingMessage = voiceController.speakStreamingMessage
export const stopSpeaking = voiceController.stopSpeaking
export const dismissAutoplayNotice = voiceController.dismissAutoplayNotice
