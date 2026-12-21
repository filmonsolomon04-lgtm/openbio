import { createMemo, onMount } from "solid-js"
import { useLanguage } from "@/context/language"
import { cleanTextForSpeech } from "./voice-client"
import { ensureVoiceStatus, speakMessage, stopSpeaking, voiceState } from "./voice-state"

export function VoiceListenButton(props: {
  keyId: string
  agentId: string
  text: string
  label?: string
  class?: string
}) {
  const language = useLanguage()

  onMount(() => {
    void ensureVoiceStatus()
  })

  const cleaned = createMemo(() => cleanTextForSpeech(props.text ?? ""))
  const active = createMemo(() => voiceState.activeKey === props.keyId)
  const state = createMemo<"idle" | "loading" | "playing">(() => {
    if (!active()) return "idle"
    if (voiceState.playbackPhase === "loading") return "loading"
    if (voiceState.playbackPhase === "playing") return "playing"
    return "idle"
  })

  const disabledReason = createMemo(() => {
    if (!cleaned().trim()) return language.t("openbio.voice.nothingToRead")
    if (voiceState.status && !voiceState.status.available) return language.t("openbio.voice.unavailable")
    return undefined
  })
  const disabled = () => Boolean(disabledReason())
  const title = () => (disabledReason() ?? props.label ?? language.t("openbio.voice.listen"))
  const label = () => {
    if (state() === "loading") return language.t("openbio.voice.generating")
    if (state() === "playing") return language.t("openbio.voice.stop")
    return language.t("openbio.voice.listen")
  }

  const onClick = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (disabled()) return
    if (state() !== "idle") {
      stopSpeaking()
      return
    }
    void speakMessage({ key: props.keyId, agentId: props.agentId, text: props.text })
  }

  return (
    <button
      type="button"
      data-testid="openbio-voice-listen-btn"
      data-agent-id={props.agentId}
      data-state={state()}
      class={`openbio-voice-listen-btn ${props.class ?? ""}`}
      classList={{
        "openbio-voice-listen-btn-loading": state() === "loading",
        "openbio-voice-listen-btn-playing": state() === "playing",
      }}
      disabled={disabled()}
      title={title()}
      aria-label={title()}
      aria-pressed={state() !== "idle"}
      onClick={onClick}
    >
      {state() === "loading" ? (
        <span class="openbio-voice-spinner" aria-hidden="true" />
      ) : state() === "playing" ? (
        <svg class="openbio-voice-icon" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" />
        </svg>
      ) : (
        <svg class="openbio-voice-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M3 6.25H5.75L9.5 3V13L5.75 9.75H3V6.25Z"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
          <path
            d="M11.5 5.5C12.3 6.2 12.75 7.05 12.75 8C12.75 8.95 12.3 9.8 11.5 10.5"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linecap="round"
          />
        </svg>
      )}
      <span class="openbio-voice-btn-label">{label()}</span>
    </button>
  )
}
