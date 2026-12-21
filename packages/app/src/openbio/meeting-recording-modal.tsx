import { Show, createEffect, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useLanguage } from "@/context/language"
import {
  buildMeetingMinutesPrompt,
  formatMeetingDuration,
  formatTranscriptWithTimestamps,
  type TranscriptSegment,
} from "./meeting-minutes"
import { sendMeetingRecordingPrompt } from "./virtual-team-state"
import { transcribeAudioBlob } from "./voice-client"
import { ensureVoiceStatus, voiceState } from "./voice-state"

type MeetingPhase = "idle" | "transcribing" | "review"

type MeetingModalState = {
  open: boolean
  phase: MeetingPhase
  file: File | null
  title: string
  transcript: string
  baseTranscript: string
  segments: TranscriptSegment[]
  durationSec: number
  elapsedSec: number
  includeTimestamps: boolean
  error: string
  sending: boolean
}

const ALLOWED_EXTENSIONS = [".mp3", ".wav", ".m4a", ".mp4", ".webm", ".ogg"]
const DEFAULT_MAX_UPLOAD_BYTES = 150 * 1024 * 1024

function initialState(): MeetingModalState {
  return {
    open: true,
    phase: "idle",
    file: null,
    title: "",
    transcript: "",
    baseTranscript: "",
    segments: [],
    durationSec: 0,
    elapsedSec: 0,
    includeTimestamps: false,
    error: "",
    sending: false,
  }
}

const [modalState, setModalState] = createStore<MeetingModalState>({ ...initialState(), open: false })

export function openMeetingRecordingModal() {
  setModalState({ ...initialState(), open: true })
  void ensureVoiceStatus()
}

export function closeMeetingRecordingModal() {
  setModalState({ open: false, phase: "idle", sending: false, error: "" })
}

export function useMeetingRecordingModal() {
  return { open: () => modalState.open, openModal: openMeetingRecordingModal, close: closeMeetingRecordingModal }
}

function extensionOf(name: string) {
  const index = name.lastIndexOf(".")
  return index >= 0 ? name.slice(index).toLowerCase() : ""
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function MeetingRecordingModal() {
  const language = useLanguage()
  let transcribeAbort: AbortController | null = null
  let elapsedTimer: ReturnType<typeof setInterval> | undefined
  let startedAt = 0

  const maxUploadBytes = () => voiceState.status?.max_upload_bytes ?? DEFAULT_MAX_UPLOAD_BYTES

  const clearElapsedTimer = () => {
    if (elapsedTimer !== undefined) {
      clearInterval(elapsedTimer)
      elapsedTimer = undefined
    }
  }

  const abortTranscription = () => {
    transcribeAbort?.abort()
    transcribeAbort = null
    clearElapsedTimer()
  }

  const close = () => {
    abortTranscription()
    closeMeetingRecordingModal()
  }

  createEffect(() => {
    if (!modalState.open) abortTranscription()
  })

  onCleanup(() => {
    abortTranscription()
  })

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (!modalState.open) return
      if (modalState.sending) return
      event.preventDefault()
      close()
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  const selectFile = (file: File | undefined) => {
    if (!file) return
    abortTranscription()
    const extension = extensionOf(file.name)
    if (!ALLOWED_EXTENSIONS.includes(extension)) {
      setModalState({
        file: null,
        phase: "idle",
        transcript: "",
        baseTranscript: "",
        segments: [],
        durationSec: 0,
        elapsedSec: 0,
        error: language.t("openbio.meeting.error.unsupported"),
      })
      return
    }
    if (file.size <= 0) {
      setModalState({
        file: null,
        phase: "idle",
        transcript: "",
        baseTranscript: "",
        segments: [],
        durationSec: 0,
        elapsedSec: 0,
        error: language.t("openbio.meeting.error.empty"),
      })
      return
    }
    const max = maxUploadBytes()
    if (file.size > max) {
      setModalState({
        file: null,
        phase: "idle",
        transcript: "",
        baseTranscript: "",
        segments: [],
        durationSec: 0,
        elapsedSec: 0,
        error: language.t("openbio.meeting.error.tooLarge", { size: formatBytes(max) }),
      })
      return
    }
    setModalState({
      file,
      title: file.name.replace(/\.[^.]+$/, "").trim() || "Meeting Recording",
      phase: "idle",
      transcript: "",
      baseTranscript: "",
      segments: [],
      durationSec: 0,
      elapsedSec: 0,
      includeTimestamps: false,
      error: "",
    })
  }

  const transcribe = async () => {
    const file = modalState.file
    if (!file || modalState.phase === "transcribing" || modalState.sending) return
    abortTranscription()
    const controller = new AbortController()
    transcribeAbort = controller
    startedAt = Date.now()
    setModalState({ phase: "transcribing", elapsedSec: 0, error: "" })
    clearElapsedTimer()
    elapsedTimer = setInterval(() => {
      if (controller.signal.aborted) return
      setModalState("elapsedSec", Math.floor((Date.now() - startedAt) / 1000))
    }, 250)

    try {
      const result = await transcribeAudioBlob(file, file.name, controller.signal)
      if (controller.signal.aborted || transcribeAbort !== controller) return
      const transcript = (result.text ?? "").trim()
      const elapsed = Number.isFinite(result.elapsed_sec) ? result.elapsed_sec : modalState.elapsedSec
      setModalState({
        phase: "review",
        transcript,
        baseTranscript: transcript,
        segments: Array.isArray(result.segments) ? result.segments : [],
        durationSec: Number.isFinite(result.duration_sec) ? result.duration_sec : 0,
        elapsedSec: elapsed,
        includeTimestamps: false,
        error: transcript ? "" : language.t("openbio.meeting.error.noTranscript"),
      })
    } catch {
      if (controller.signal.aborted || transcribeAbort !== controller) return
      setModalState({
        phase: "idle",
        error: language.t("openbio.meeting.error.transcribe"),
      })
    } finally {
      if (transcribeAbort === controller) {
        transcribeAbort = null
        clearElapsedTimer()
      }
    }
  }

  const cancelTranscribe = () => {
    abortTranscription()
    setModalState({ phase: "idle", elapsedSec: 0, error: "" })
  }

  const toggleTimestamps = (checked: boolean) => {
    setModalState("includeTimestamps", checked)
    if (checked) {
      const formatted = formatTranscriptWithTimestamps(modalState.segments)
      if (formatted.trim()) setModalState("transcript", formatted)
    } else {
      setModalState("transcript", modalState.baseTranscript || modalState.transcript)
    }
  }

  const sendToElena = async () => {
    if (modalState.sending || modalState.phase === "transcribing") return
    const file = modalState.file
    const transcript = modalState.transcript.trim()
    if (!file || !transcript) {
      setModalState("error", language.t("openbio.meeting.error.noTranscript"))
      return
    }
    const prompt = buildMeetingMinutesPrompt({
      title: modalState.title.trim() || "Meeting Recording",
      filename: file.name,
      durationSec: modalState.durationSec,
      transcript: modalState.transcript,
      includeTimestamps: modalState.includeTimestamps,
    })
    setModalState({ sending: true, error: "" })
    try {
      await sendMeetingRecordingPrompt(prompt)
      close()
    } catch {
      setModalState({ sending: false, error: language.t("openbio.meeting.error.send") })
    }
  }

  return (
    <Portal>
      <Show when={modalState.open}>
        <div
          class="openbio-meeting-backdrop"
          data-openbio-meeting-backdrop
          onClick={(event) => {
            if (event.target !== event.currentTarget || modalState.sending) return
            close()
          }}
        >
          <section
            data-testid="openbio-meeting-modal"
            data-component="openbio-meeting-modal"
            class="openbio-meeting-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="openbio-meeting-modal-title"
          >
            <header class="openbio-meeting-modal-header">
              <div class="min-w-0">
                <h2 id="openbio-meeting-modal-title">{language.t("openbio.meeting.modalTitle")}</h2>
                <p data-testid="openbio-meeting-privacy-notice" class="openbio-meeting-privacy">
                  {language.t("openbio.meeting.privacy")}
                </p>
              </div>
              <button
                type="button"
                data-testid="openbio-meeting-close-btn"
                class="openbio-meeting-close"
                aria-label={language.t("openbio.meeting.dismiss")}
                disabled={modalState.sending}
                onClick={close}
              >
                ×
              </button>
            </header>

            <div class="openbio-meeting-modal-body">
              <div class="openbio-meeting-field">
                <label for="openbio-meeting-file-input" class="openbio-meeting-label">
                  {language.t("openbio.meeting.fileLabel")}
                </label>
                <input
                  id="openbio-meeting-file-input"
                  data-testid="openbio-meeting-file-input"
                  class="openbio-meeting-file-input"
                  type="file"
                  accept=".mp3,.wav,.m4a,.mp4,.webm,.ogg"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ""
                    selectFile(file)
                  }}
                />
                <p data-testid="openbio-meeting-file-hint" class="openbio-meeting-hint">
                  {language.t("openbio.meeting.fileHint", { size: formatBytes(maxUploadBytes()) })}
                </p>
                <Show when={modalState.file}>
                  {(file) => (
                    <div data-testid="openbio-meeting-file-meta" class="openbio-meeting-file-meta">
                      <span class="openbio-meeting-file-name">{file().name}</span>
                      <span class="openbio-meeting-file-size">{formatBytes(file().size)}</span>
                    </div>
                  )}
                </Show>
              </div>

              <div class="openbio-meeting-field">
                <label for="openbio-meeting-title" class="openbio-meeting-label">
                  {language.t("openbio.meeting.titleLabel")}
                </label>
                <input
                  id="openbio-meeting-title"
                  data-testid="openbio-meeting-title"
                  class="openbio-meeting-input"
                  type="text"
                  value={modalState.title}
                  placeholder={language.t("openbio.meeting.titlePlaceholder")}
                  onInput={(event) => setModalState("title", event.currentTarget.value)}
                />
              </div>

              <div class="openbio-meeting-actions-row">
                <button
                  type="button"
                  data-testid="openbio-meeting-transcribe-btn"
                  class="openbio-meeting-primary-btn"
                  disabled={
                    !modalState.file || modalState.phase === "transcribing" || modalState.sending
                  }
                  onClick={() => void transcribe()}
                >
                  {language.t("openbio.meeting.transcribe")}
                </button>
                <Show when={modalState.phase === "transcribing"}>
                  <div data-testid="openbio-meeting-transcribing" class="openbio-meeting-transcribing">
                    <span class="openbio-voice-spinner" aria-hidden="true" />
                    <span>{language.t("openbio.meeting.transcribing")}</span>
                    <span class="openbio-meeting-badge">{formatMeetingDuration(modalState.elapsedSec)}</span>
                    <button
                      type="button"
                      data-testid="openbio-meeting-cancel-btn"
                      class="openbio-meeting-secondary-btn"
                      onClick={cancelTranscribe}
                    >
                      {language.t("openbio.meeting.cancel")}
                    </button>
                  </div>
                </Show>
              </div>

              <Show when={modalState.error}>
                {(error) => (
                  <div
                    data-testid="openbio-meeting-error"
                    class="openbio-meeting-error"
                    role="alert"
                  >
                    {error()}
                  </div>
                )}
              </Show>

              <Show when={modalState.phase === "review"}>
                <div class="openbio-meeting-review">
                  <div class="openbio-meeting-badges">
                    <span class="openbio-meeting-badge">
                      {language.t("openbio.meeting.duration", {
                        value: formatMeetingDuration(modalState.durationSec),
                      })}
                    </span>
                    <span class="openbio-meeting-badge">
                      {language.t("openbio.meeting.elapsed", {
                        value: formatMeetingDuration(modalState.elapsedSec),
                      })}
                    </span>
                  </div>
                  <label for="openbio-meeting-transcript" class="openbio-meeting-label">
                    {language.t("openbio.meeting.transcriptLabel")}
                  </label>
                  <textarea
                    id="openbio-meeting-transcript"
                    data-testid="openbio-meeting-transcript"
                    class="openbio-meeting-textarea"
                    rows={7}
                    value={modalState.transcript}
                    placeholder={language.t("openbio.meeting.transcriptPlaceholder")}
                    onInput={(event) => setModalState("transcript", event.currentTarget.value)}
                  />
                  <label class="openbio-meeting-checkbox">
                    <input
                      data-testid="openbio-meeting-include-timestamps"
                      type="checkbox"
                      checked={modalState.includeTimestamps}
                      disabled={modalState.segments.length === 0}
                      onChange={(event) => toggleTimestamps(event.currentTarget.checked)}
                    />
                    <span>{language.t("openbio.meeting.includeTimestamps")}</span>
                  </label>
                </div>
              </Show>
            </div>

            <footer class="openbio-meeting-modal-footer">
              <button
                type="button"
                class="openbio-meeting-secondary-btn"
                disabled={modalState.sending}
                onClick={close}
              >
                {language.t("common.cancel")}
              </button>
              <button
                type="button"
                data-testid="openbio-meeting-send-btn"
                class="openbio-meeting-primary-btn"
                disabled={
                  modalState.phase !== "review" ||
                  modalState.sending ||
                  !modalState.file ||
                  !modalState.transcript.trim()
                }
                onClick={() => void sendToElena()}
              >
                {modalState.sending
                  ? language.t("openbio.meeting.sending")
                  : language.t("openbio.meeting.send")}
              </button>
            </footer>
          </section>
        </div>
      </Show>
    </Portal>
  )
}
