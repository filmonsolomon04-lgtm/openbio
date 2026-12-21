import { For, Show, createMemo } from "solid-js"
import { useLanguage } from "@/context/language"
import type { HuddleTileStatus } from "./huddle-state"
import { resolveLocalPortraitSource, VirtualTeamAvatar, virtualTeamPortraitProfile } from "./virtual-team-avatar"
import type { VirtualTeamMember } from "./virtual-team"

export type HuddleTileReplayState = "idle" | "loading" | "playing"

function clamp(value: number) {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function memberStagger(id: string) {
  let total = 0
  for (let index = 0; index < id.length; index++) total += id.charCodeAt(index)
  return total % 7
}

const EQ_BARS = [0, 1, 2, 3, 4] as const

function statusLabelKey(status: HuddleTileStatus) {
  if (status === "thinking") return "openbio.huddle.status.thinking" as const
  if (status === "speaking") return "openbio.huddle.status.speaking" as const
  if (status === "spoken") return "openbio.huddle.status.spoken" as const
  return "openbio.huddle.status.idle" as const
}

export function HuddleTile(props: {
  member: VirtualTeamMember
  status: HuddleTileStatus
  audioLevel: number
  canReplay: boolean
  replayState: HuddleTileReplayState
  chair?: boolean
  onReplay: () => void
  onStop: () => void
}) {
  const language = useLanguage()
  const stagger = createMemo(() => memberStagger(props.member.id))
  const isSpeaking = () => props.status === "speaking"
  const level = () => (isSpeaking() ? clamp(props.audioLevel) : 0)
  const profile = () => virtualTeamPortraitProfile(props.member.id)
  const skin = () => profile()?.skin ?? "#e8c4a2"
  const hasPhoto = () => Boolean(resolveLocalPortraitSource(props.member))
  const isPhotoTile = () => hasPhoto()

  const mouthRy = () => 0.55 + level() * 2.9
  const mouthOpacity = () => (isSpeaking() ? 0.95 : 0.55)
  const headTilt = () => {
    if (!isSpeaking()) return undefined
    const pulse = Math.sin(level() * Math.PI)
    return `rotate(${(level() * 2.4 - 0.8).toFixed(2)}deg) translateY(${(pulse * -1.4).toFixed(2)}px)`
  }
  const portraitMotion = () => {
    if (!isSpeaking()) return undefined
    if (!isPhotoTile()) return headTilt()
    const scale = 1.015 + level() * 0.02
    const lift = level() * 2
    return `scale(${scale.toFixed(4)}) translateY(${(-lift).toFixed(2)}px)`
  }

  const barHeight = (index: number) => {
    const active = isSpeaking()
    if (!active) return 4
    const weights = [0.62, 1, 0.78, 0.92, 0.56]
    const weight = weights[index] ?? 0.75
    const ripple = 0.55 + 0.45 * Math.abs(Math.sin(level() * 9 + index * 1.37))
    return Math.round(5 + level() * 21 * weight * ripple)
  }

  const replayLabel = () => {
    if (props.replayState === "loading") return language.t("openbio.voice.generating")
    if (props.replayState === "playing") return language.t("openbio.voice.stop")
    return language.t("openbio.huddle.replay")
  }

  const replayTitle = () => {
    if (props.replayState !== "idle") return language.t("openbio.voice.stop")
    return language.t("openbio.huddle.replayLatest", { name: props.member.name })
  }

  const onClickReplay = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (props.replayState !== "idle") {
      props.onStop()
      return
    }
    if (!props.canReplay) return
    props.onReplay()
  }

  return (
    <article
      data-testid="openbio-huddle-tile"
      data-agent-id={props.member.id}
      data-chair={props.chair ? "true" : undefined}
      data-portrait-mode={isPhotoTile() ? "photo" : "svg"}
      data-speaking={isSpeaking() ? "true" : "false"}
      data-state={props.status}
      class="openbio-huddle-tile"
      classList={{
        "openbio-huddle-tile-speaking": isSpeaking(),
        "openbio-huddle-tile-thinking": props.status === "thinking",
        "openbio-huddle-tile-spoken": props.status === "spoken",
        "openbio-huddle-tile-chair": props.chair === true,
      }}
      style={`--openbio-huddle-accent:${props.member.accent};--openbio-huddle-level:${level().toFixed(3)};--openbio-huddle-blink-delay:${stagger() * 470}ms;--openbio-huddle-breathe-delay:${stagger() * 330}ms`}
    >
      <div class="openbio-huddle-stage">
        <div class="openbio-huddle-stage-backdrop" aria-hidden="true">
          <span class="openbio-huddle-stage-orb" />
          <span class="openbio-huddle-stage-grid" />
        </div>

        <Show when={isSpeaking()}>
          <span class="openbio-huddle-speaking-ring" aria-hidden="true" />
        </Show>

        <div
          class="openbio-huddle-portrait-wrap"
          classList={{ "openbio-huddle-portrait-speaking": isSpeaking() }}
          style={portraitMotion() ? { transform: portraitMotion() } : undefined}
        >
          <VirtualTeamAvatar member={props.member} size={176} class="openbio-huddle-portrait" />
          <Show when={!isPhotoTile()}>
            <svg class="openbio-huddle-face-overlay" viewBox="0 0 64 64" aria-hidden="true">
              <g class="openbio-huddle-eyelids">
                <rect x="25.9" y="27.1" width="3.1" height="2.7" rx="1.1" fill={skin()} />
                <rect x="35.1" y="27.1" width="3.1" height="2.7" rx="1.1" fill={skin()} />
              </g>
              <ellipse
                class="openbio-huddle-mouth"
                cx="32"
                cy="34.85"
                rx="3.25"
                ry={mouthRy()}
                fill="#7e4f4f"
                opacity={mouthOpacity()}
              />
            </svg>
          </Show>
        </div>

        <Show when={isSpeaking()}>
          <div
            data-testid="openbio-huddle-eq"
            data-agent-id={props.member.id}
            class="openbio-huddle-eq"
            aria-hidden="true"
          >
            <For each={EQ_BARS}>
              {(index) => (
                <span
                  class="openbio-huddle-eq-bar"
                  style={{ height: `${barHeight(index)}px` }}
                />
              )}
            </For>
          </div>
        </Show>
      </div>

      <div class="openbio-huddle-tile-meta">
        <div class="openbio-huddle-tile-identity">
          <div class="openbio-huddle-tile-name">{props.member.name}</div>
          <div class="openbio-huddle-tile-role">
            {props.chair ? language.t("openbio.huddle.meetingChair") : props.member.title}
          </div>
          <span class="openbio-huddle-readonly">{language.t("openbio.huddle.readOnlyBadge")}</span>
        </div>
        <div class="openbio-huddle-tile-controls">
          <span
            data-testid="openbio-huddle-tile-status"
            data-state={props.status}
            class="openbio-huddle-status-pill"
          >
            {language.t(statusLabelKey(props.status))}
          </span>
          <button
            type="button"
            data-testid="openbio-huddle-tile-replay-btn"
            data-agent-id={props.member.id}
            data-state={props.replayState}
            class="openbio-huddle-replay-btn"
            classList={{ "openbio-huddle-replay-btn-active": props.replayState !== "idle" }}
            disabled={!props.canReplay && props.replayState === "idle"}
            title={replayTitle()}
            aria-label={replayTitle()}
            onClick={onClickReplay}
          >
            {replayLabel()}
          </button>
        </div>
      </div>
    </article>
  )
}
