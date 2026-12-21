import { createMemo, For, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { VirtualTeamAvatar } from "./virtual-team-avatar"
import { openMeetingRecordingModal } from "./meeting-recording-modal"
import { openTeamHuddle } from "./huddle-state"
import { requestVirtualTeamConsult, useTeamSelection } from "./virtual-team-state"
import {
  getVirtualTeamMember,
  VIRTUAL_TEAM_MEMBERS,
  VIRTUAL_TEAM_SUBTITLE,
  type VirtualTeamMember,
} from "./virtual-team"

const HOME_SPECIALISTS = VIRTUAL_TEAM_MEMBERS.filter(
  (member) => member.group === "core" || member.group === "review",
)

export function VirtualTeamHome() {
  const language = useLanguage()
  const selection = useTeamSelection()
  const director = getVirtualTeamMember("director")!
  const selectedIds = createMemo(() =>
    VIRTUAL_TEAM_MEMBERS.filter(
      (member) => member.group !== "director" && selection.selected().includes(member.id),
    ).map((member) => member.id),
  )
  const consultLabel = createMemo(() => {
    const ids = selectedIds()
    if (ids.length === 1) return `Consult ${getVirtualTeamMember(ids[0]!)?.name ?? "Specialist"}`
    return `Consult Selected (${ids.length})`
  })

  const activate = (consult: Parameters<typeof requestVirtualTeamConsult>[0]) => {
    void requestVirtualTeamConsult(consult)
  }

  return (
    <section data-openbio-team-home class="openbio-team-home" aria-labelledby="openbio-team-home-heading">
      <header class="openbio-team-home-header">
        <h2 id="openbio-team-home-heading">Your Virtual Team</h2>
        <span>{VIRTUAL_TEAM_SUBTITLE}</span>
      </header>

      <div data-component="openbio-home-lead" class="openbio-home-lead">
        <div class="openbio-home-lead-main">
          <VirtualTeamAvatar member={director} size={44} />
          <div class="min-w-0">
            <div class="openbio-home-lead-name">Elena · Project Director</div>
            <p class="openbio-home-lead-copy">
              Daily front door · frames strategy, asks clarifying questions, and coordinates specialists
            </p>
          </div>
        </div>
        <div class="openbio-home-lead-actions">
          <button
            type="button"
            data-testid="openbio-upload-meeting-btn"
            class="openbio-team-secondary-action openbio-home-upload-meeting"
            onClick={() => openMeetingRecordingModal()}
          >
            {language.t("openbio.meeting.uploadButton")}
          </button>
          <button
            type="button"
            data-testid="openbio-home-huddle-btn"
            class="openbio-team-secondary-action openbio-home-huddle"
            onClick={() => openTeamHuddle()}
          >
            {language.t("openbio.huddle.openButton")}
          </button>
          <button
            type="button"
            data-action="openbio-home-brief-elena"
            class="openbio-team-primary-action openbio-home-brief"
            onClick={() => activate({ kind: "director" })}
          >
            Brief Elena
          </button>
        </div>
      </div>

      <div data-component="openbio-home-team-grid" class="openbio-home-team-grid">
        <For each={HOME_SPECIALISTS}>
          {(member) => (
            <HomeSpecialistCard
              member={member}
              selected={selection.selected().includes(member.id)}
              onSelect={() => activate({ kind: "specialists", ids: [member.id] })}
              onToggle={() => selection.toggle(member.id)}
            />
          )}
        </For>
      </div>

      <Show when={selectedIds().length >= 1}>
        <div data-component="openbio-home-multiselect" class="openbio-home-multiselect">
          <span class="openbio-home-multiselect-count">{selectedIds().length} selected</span>
          <button
            type="button"
            data-action="openbio-home-consult-selected"
            class="openbio-team-primary-action"
            onClick={() => activate({ kind: "specialists", ids: selectedIds() })}
          >
            {consultLabel()}
          </button>
          <button
            type="button"
            data-action="openbio-home-clear-selected"
            class="openbio-team-link"
            onClick={() => selection.clear()}
          >
            Clear
          </button>
        </div>
      </Show>
    </section>
  )
}

function HomeSpecialistCard(props: {
  member: VirtualTeamMember
  selected: boolean
  onSelect: () => void
  onToggle: () => void
}) {
  return (
    <div
      data-openbio-home-specialist={props.member.id}
      data-openbio-team-card={props.member.id}
      data-selected={props.selected ? "" : undefined}
      class="openbio-home-specialist"
      role="button"
      tabIndex={0}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("input, label")) return
        props.onSelect()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        props.onSelect()
      }}
    >
      <VirtualTeamAvatar member={props.member} size={36} />
      <div class="min-w-0 flex-1">
        <div class="openbio-home-specialist-top">
          <span class="openbio-team-card-name">{props.member.name}</span>
          <Show when={props.member.group === "review"}>
            <span class="openbio-home-review-tag">Review Bench</span>
          </Show>
        </div>
        <div class="openbio-team-card-role">{props.member.title}</div>
        <div class="openbio-team-card-focus">{props.member.focus}</div>
      </div>
      <label class="openbio-team-check" onClick={(event) => event.stopPropagation()}>
        <input
          type="checkbox"
          aria-label={`Select ${props.member.name} for combined review`}
          checked={props.selected}
          onChange={props.onToggle}
        />
      </label>
    </div>
  )
}
