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
}

type ActiveSession = {
  key: string
  abort: AbortController
  urls: Set<string>
  audio: SpeechAudioElement | null
  cancelCurrent: ((error?: unknown) => void) | null
  stopped: boolean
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

export function createVoiceController(overrides: Partial<VoiceControllerDeps> = {}) {
  const deps: VoiceControllerDeps = { ...defaultDeps, ...overrides }
  const [state, setState] = createStore<VoiceState>({
    status: null,
    statusLoading: false,
    statusError: null,
    activeKey: null,
    playbackPhase: "idle",
    playbackError: null,
    autoSpeak: readAutoSpeakPreference(),
    autoplayNotice: null,
  })

  let statusRequest: Promise<VoiceStatus> | null = null
  let session: ActiveSession | null = null

  function setAutoSpeak(enabled: boolean) {
    const next = Boolean(enabled)
    setState("autoSpeak", next)
    writeAutoSpeakPreference(next)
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

  function disposeSession(active: ActiveSession) {
    active.stopped = true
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
    setState("activeKey", null)
    setState("playbackPhase", "idle")
    setState("playbackError", null)
  }

  function speakMessage(input: SpeakMessageInput): Promise<void> {
    stopSpeaking()
    setState("autoplayNotice", null)

    const cleaned = cleanTextForSpeech(input.text)
    const chunks = splitSpeechChunks(cleaned)
    if (chunks.length === 0) {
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
              if (active.audio === audio) active.audio = null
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

  return {
    state,
    ensureVoiceStatus,
    speakMessage,
    stopSpeaking,
    setAutoSpeak,
    dismissAutoplayNotice,
  }
}

const voiceController = createVoiceController()

export const voiceState = voiceController.state
export const voiceStore = voiceState
export const autoSpeak = () => voiceState.autoSpeak
export const setAutoSpeak = voiceController.setAutoSpeak
export const ensureVoiceStatus = voiceController.ensureVoiceStatus
export const speakMessage = voiceController.speakMessage
export const stopSpeaking = voiceController.stopSpeaking
export const dismissAutoplayNotice = voiceController.dismissAutoplayNotice
