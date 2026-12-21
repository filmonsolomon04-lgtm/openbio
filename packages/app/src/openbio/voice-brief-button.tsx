import { Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { pickRecorderMimeType, transcribeAudioBlob } from "./voice-client"
import {
  autoSpeak,
  dismissAutoplayNotice,
  ensureVoiceStatus,
  setAutoSpeak,
  stopSpeaking,
  voiceState,
} from "./voice-state"

type BriefPhase = "idle" | "recording" | "transcribing"

function formatElapsed(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(whole / 60)
  const remainder = whole % 60
  return `${minutes}:${String(remainder).padStart(2, "0")}`
}

function extensionForBlob(blob: Blob, mimeType: string | undefined) {
  const type = (blob.type || mimeType || "").toLowerCase()
  if (type.includes("ogg")) return "ogg"
  if (type.includes("mp4") || type.includes("m4a")) return "m4a"
  return "webm"
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError"
}

export function VoiceBriefButton(props: {
  onTranscript: (text: string) => void
  disabled?: boolean
}) {
  const language = useLanguage()
  const [state, setState] = createStore<{
    phase: BriefPhase
    elapsed: number
    error: string
  }>({
    phase: "idle",
    elapsed: 0,
    error: "",
  })

  let recorder: MediaRecorder | null = null
  let stream: MediaStream | null = null
  let chunks: Blob[] = []
  let timer: ReturnType<typeof setInterval> | null = null
  let startedAt = 0
  let transcribeAbort: AbortController | null = null
  let disposed = false

  const clearTimer = () => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  const stopTracks = () => {
    const current = stream
    stream = null
    if (!current) return
    try {
      for (const track of current.getTracks()) {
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

  const finalizeCapture = () => {
    try {
      clearTimer()
    } finally {
      stopTracks()
      recorder = null
    }
  }

  const statusDisabled = () =>
    voiceState.status !== null && (!voiceState.status.available || !voiceState.status.stt_ready)
  const buttonDisabled = () =>
    Boolean(props.disabled) || statusDisabled() || state.phase === "transcribing"

  const tooltip = () => {
    if (state.phase === "recording") return language.t("openbio.voice.stopAndTranscribe")
    if (state.phase === "transcribing") return language.t("openbio.voice.transcribing")
    if (props.disabled || statusDisabled()) return language.t("openbio.voice.unavailable")
    return language.t("openbio.voice.voiceBrief")
  }

  const finishRecording = async (finished: MediaRecorder, selectedMime: string | undefined) => {
    clearTimer()
    stopTracks()
    const captured = chunks
    chunks = []
    if (disposed) return

    const blob = new Blob(captured, { type: finished.mimeType || selectedMime || "audio/webm" })
    if (blob.size === 0) {
      setState("phase", "idle")
      setState("error", language.t("openbio.voice.error.empty"))
      return
    }

    setState("phase", "transcribing")
    setState("error", "")
    const abort = new AbortController()
    transcribeAbort = abort
    try {
      const filename = `voice-briefing.${extensionForBlob(blob, selectedMime)}`
      const result = await transcribeAudioBlob(blob, filename, abort.signal)
      const text = (result.text ?? "").trim()
      if (!text) {
        setState("error", language.t("openbio.voice.error.empty"))
        return
      }
      if (!disposed) props.onTranscript(text)
    } catch (error) {
      if (disposed || abort.signal.aborted || isAbortError(error)) return
      setState("error", language.t("openbio.voice.error.transcribe"))
    } finally {
      if (transcribeAbort === abort) transcribeAbort = null
      if (!disposed) setState("phase", "idle")
    }
  }

  const stopRecording = () => {
    const current = recorder
    try {
      if (current && current.state !== "inactive") current.stop()
    } catch {
      finalizeCapture()
      setState("phase", "idle")
      return
    } finally {
      clearTimer()
      stopTracks()
    }
  }

  const startRecording = async () => {
    stopSpeaking()
    setState("error", "")
    const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined
    if (
      !mediaDevices ||
      typeof mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      setState("error", language.t("openbio.voice.error.micUnsupported"))
      return
    }

    try {
      const nextStream = await mediaDevices.getUserMedia({ audio: true })
      if (disposed) {
        for (const track of nextStream.getTracks()) track.stop()
        return
      }
      stream = nextStream
      chunks = []
      const selectedMime = pickRecorderMimeType()
      const nextRecorder = selectedMime
        ? new MediaRecorder(nextStream, { mimeType: selectedMime })
        : new MediaRecorder(nextStream)
      recorder = nextRecorder
      nextRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data)
      }
      nextRecorder.onerror = () => {
        finalizeCapture()
        setState("phase", "idle")
        setState("error", language.t("openbio.voice.error.mic"))
      }
      nextRecorder.onstop = () => {
        try {
          finalizeCapture()
        } finally {
          void finishRecording(nextRecorder, selectedMime)
        }
      }
      nextRecorder.start()
      startedAt = Date.now()
      setState("phase", "recording")
      setState("elapsed", 0)
      clearTimer()
      timer = setInterval(() => {
        setState("elapsed", Math.floor((Date.now() - startedAt) / 1000))
      }, 250)
    } catch {
      stopTracks()
      recorder = null
      setState("phase", "idle")
      setState("error", language.t("openbio.voice.error.mic"))
    }
  }

  const onClick = () => {
    if (state.phase === "recording") {
      stopRecording()
      return
    }
    if (state.phase === "transcribing" || buttonDisabled()) return
    void startRecording()
  }

  onMount(() => {
    void ensureVoiceStatus()
  })

  onCleanup(() => {
    disposed = true
    transcribeAbort?.abort()
    transcribeAbort = null
    clearTimer()
    const current = recorder
    if (current && current.state !== "inactive") {
      try {
        current.stop()
      } catch {
        // Ignore stop errors during teardown.
      }
    }
    stopTracks()
  })

  return (
    <span class="openbio-voice-brief-wrap">
      <button
        type="button"
        data-testid="openbio-voice-mic-btn"
        data-state={state.phase}
        class="openbio-voice-brief-btn"
        classList={{
          "openbio-voice-brief-btn-recording": state.phase === "recording",
          "openbio-voice-brief-btn-transcribing": state.phase === "transcribing",
        }}
        disabled={buttonDisabled()}
        title={tooltip()}
        aria-label={tooltip()}
        onClick={onClick}
      >
        {state.phase === "recording" ? (
          <>
            <span class="openbio-voice-recording-dot" aria-hidden="true" />
            <span class="openbio-voice-elapsed">{formatElapsed(state.elapsed)}</span>
          </>
        ) : state.phase === "transcribing" ? (
          <>
            <span class="openbio-voice-spinner" aria-hidden="true" />
            <span class="openbio-voice-btn-label">{language.t("openbio.voice.transcribing")}</span>
          </>
        ) : (
          <svg class="openbio-voice-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="5.5" y="2" width="5" height="8" rx="2.5" stroke="currentColor" stroke-width="1.2" />
            <path
              d="M3.5 7.5C3.5 9.98528 5.51472 12 8 12C10.4853 12 12.5 9.98528 12.5 7.5M8 12V14M5.5 14H10.5"
              stroke="currentColor"
              stroke-width="1.2"
              stroke-linecap="round"
            />
          </svg>
        )}
      </button>
      {state.error ? (
        <span data-testid="openbio-voice-error" class="openbio-voice-error" role="alert">
          <span class="openbio-voice-error-text">{state.error}</span>
          <button
            type="button"
            class="openbio-voice-error-dismiss"
            aria-label={language.t("openbio.voice.error.dismiss")}
            title={language.t("openbio.voice.error.dismiss")}
            onClick={() => setState("error", "")}
          >
            ×
          </button>
        </span>
      ) : null}
    </span>
  )
}

export function VoiceAutoSpeakButton() {
  const language = useLanguage()

  onMount(() => {
    void ensureVoiceStatus()
  })

  const tooltip = () => language.t("openbio.voice.autoSpeakTooltip")

  return (
    <span class="openbio-voice-autospeak-wrap">
      <button
        type="button"
        data-testid="openbio-voice-autospeak-btn"
        data-state={autoSpeak() ? "on" : "off"}
        class="openbio-voice-autospeak-btn"
        classList={{ "openbio-voice-autospeak-btn-on": autoSpeak() }}
        aria-pressed={autoSpeak()}
        title={tooltip()}
        aria-label={tooltip()}
        onClick={() => setAutoSpeak(!autoSpeak())}
      >
        <svg class="openbio-voice-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M2.75 6.25H5.25L8.75 3.25V12.75L5.25 9.75H2.75V6.25Z"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <path
            d="M10.75 5.75C11.45 6.35 11.85 7.1 11.85 8C11.85 8.9 11.45 9.65 10.75 10.25"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
          />
          <path
            d="M12.35 4.2C13.45 5.1 14.1 6.45 14.1 8C14.1 9.55 13.45 10.9 12.35 11.8"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
          />
        </svg>
        <span class="openbio-voice-btn-label">{language.t("openbio.voice.autoSpeakLabel")}</span>
      </button>
      <Show when={voiceState.autoplayNotice}>
        {(notice) => (
          <span
            data-testid="openbio-voice-autoplay-notice"
            class="openbio-voice-autoplay-notice"
            role="alert"
          >
            <span class="openbio-voice-autoplay-notice-text">{notice()}</span>
            <button
              type="button"
              data-testid="openbio-voice-autoplay-dismiss"
              class="openbio-voice-error-dismiss"
              aria-label={language.t("openbio.voice.noticeDismiss")}
              title={language.t("openbio.voice.noticeDismiss")}
              onClick={() => dismissAutoplayNotice()}
            >
              ×
            </button>
          </span>
        )}
      </Show>
    </span>
  )
}
