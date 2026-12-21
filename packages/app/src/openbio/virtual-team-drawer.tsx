import { createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { useLanguage } from "@/context/language"
import { MeetingRecordingModal, openMeetingRecordingModal } from "./meeting-recording-modal"
import { openTeamHuddle } from "./huddle-state"
import type { OpenBioPairController } from "./pair"
import {
  activeConsult,
  clearConsult,
  readConsult,
  requestPromptFocus,
  requestVirtualTeamConsult,
  useTeamDrawer,
  useTeamSelection,
} from "./virtual-team-state"
import { VirtualTeamAvatar } from "./virtual-team-avatar"
import {
  formatConsultChipLabel,
  getVirtualTeamMember,
  getVirtualTeamMembers,
  VIRTUAL_TEAM_MEMBERS,
  VIRTUAL_TEAM_SUBTITLE,
  type VirtualTeamConsult,
  type VirtualTeamId,
  type VirtualTeamMember,
} from "./virtual-team"

const TOGGLE_STACK_IDS: VirtualTeamId[] = ["director", "sophie-reg", "jenny-md", "bob-biostats"]

export function OpenBioTeamToggle() {
  const drawer = useTeamDrawer()
  const members = TOGGLE_STACK_IDS.map((id) => getVirtualTeamMember(id)).filter(
    (member): member is VirtualTeamMember => Boolean(member),
  )
  const active = () => drawer.open() || activeConsult() !== null

  return (
    <button
      type="button"
      data-openbio-team-toggle
      data-active={active() ? "" : undefined}
      class="openbio-team-toggle"
      aria-expanded={drawer.open()}
      aria-controls="openbio-team-drawer"
      onClick={() => drawer.toggle()}
    >
      <span class="openbio-team-toggle-stack" aria-hidden="true">
        <For each={members}>
          {(member) => (
            <span class="openbio-team-toggle-avatar">
              <VirtualTeamAvatar member={member} size={18} />
            </span>
          )}
        </For>
      </span>
      <span class="openbio-team-toggle-label">Team</span>
      <Show when={active()}>
        <span class="openbio-team-toggle-indicator" aria-hidden="true" />
      </Show>
    </button>
  )
}

export function OpenBioTeamDrawer() {
  const language = useLanguage()
  const drawer = useTeamDrawer()
  const selection = useTeamSelection()
  const director = getVirtualTeamMember("director")!
  const core = VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === "core")
  const review = VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === "review")
  const utility = VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === "utility")

  const selectedIds = createMemo(() =>
    VIRTUAL_TEAM_MEMBERS.filter((member) => member.group !== "director" && selection.selected().includes(member.id)).map(
      (member) => member.id,
    ),
  )
  const consultLabel = createMemo(() => {
    const ids = selectedIds()
    if (ids.length === 1) return `Consult ${getVirtualTeamMember(ids[0]!)?.name ?? "Specialist"}`
    return `Consult Selected (${ids.length})`
  })

  const close = () => {
    drawer.close()
  }

  const choose = (consult: VirtualTeamConsult) => {
    void requestVirtualTeamConsult(consult)
  }

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && drawer.open()) {
        event.preventDefault()
        close()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  return (
    <>
      <Portal>
        <Show when={drawer.open()}>
        <aside
          id="openbio-team-drawer"
          data-openbio-team-drawer
          data-open={drawer.open() ? "true" : "false"}
          role="dialog"
          aria-label="Virtual Team"
          class="openbio-team-drawer"
        >
          <header class="openbio-team-drawer-header">
            <div class="min-w-0">
              <h2>Virtual Team</h2>
              <p>{VIRTUAL_TEAM_SUBTITLE}</p>
            </div>
            <button
              type="button"
              data-action="openbio-close-team"
              class="openbio-team-drawer-close"
              aria-label="Close Virtual Team drawer"
              onClick={close}
            >
              ×
            </button>
          </header>

          <div class="openbio-team-drawer-body">
            <section data-section="director" class="openbio-team-drawer-section">
              <h3>Project Lead</h3>
              <div data-openbio-team-card="director" data-openbio-team-member="director" class="openbio-team-lead-card">
                <div class="openbio-team-lead-main">
                  <VirtualTeamAvatar member={director} size={44} />
                  <div class="min-w-0">
                    <div class="openbio-team-card-name">Elena · Project Director</div>
                    <div class="openbio-team-card-role">Regulatory Program Lead</div>
                    <p class="openbio-team-lead-copy">Daily front door · coordinates specialists & action plans</p>
                  </div>
                </div>
                <button
                  type="button"
                  data-action="openbio-brief-elena"
                  class="openbio-team-primary-action"
                  onClick={() => choose({ kind: "director" })}
                >
                  Brief Elena
                </button>
                <button
                  type="button"
                  data-testid="openbio-drawer-upload-meeting-btn"
                  class="openbio-team-secondary-action openbio-drawer-upload-meeting"
                  onClick={() => openMeetingRecordingModal()}
                >
                  {language.t("openbio.meeting.uploadButton")}
                </button>
                <button
                  type="button"
                  data-testid="openbio-drawer-huddle-btn"
                  class="openbio-team-secondary-action openbio-drawer-huddle"
                  onClick={() => {
                    drawer.close()
                    openTeamHuddle()
                  }}
                >
                  {language.t("openbio.huddle.openButton")}
                </button>
              </div>
            </section>

            <section data-section="core" class="openbio-team-drawer-section">
              <h3>Core Team</h3>
              <div class="openbio-team-card-list">
                <For each={core}>
                  {(member) => (
                    <SpecialistCard
                      member={member}
                      selected={selection.selected().includes(member.id)}
                      onSelect={() => choose({ kind: "specialists", ids: [member.id] })}
                      onToggle={() => selection.toggle(member.id)}
                    />
                  )}
                </For>
              </div>
            </section>

            <section data-section="review" class="openbio-team-drawer-section">
              <h3>Review Bench</h3>
              <div class="openbio-team-card-list">
                <For each={review}>
                  {(member) => (
                    <SpecialistCard
                      member={member}
                      selected={selection.selected().includes(member.id)}
                      onSelect={() => choose({ kind: "specialists", ids: [member.id] })}
                      onToggle={() => selection.toggle(member.id)}
                    />
                  )}
                </For>
              </div>
            </section>

            <section data-section="utility" class="openbio-team-drawer-section">
              <h3>Publishing Utility</h3>
              <For each={utility}>
                {(member) => (
                  <div
                    data-openbio-team-card={member.id}
                    data-openbio-team-member={member.id}
                    class="openbio-team-utility-row"
                    role="button"
                    tabIndex={0}
                    onClick={() => choose({ kind: "specialists", ids: [member.id] })}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return
                      event.preventDefault()
                      choose({ kind: "specialists", ids: [member.id] })
                    }}
                  >
                    <VirtualTeamAvatar member={member} size={26} />
                    <div class="min-w-0 flex-1">
                      <div class="openbio-team-card-name">{member.name}</div>
                      <div class="openbio-team-card-role">{member.title}</div>
                      <div class="openbio-team-utility-focus">{member.focus}</div>
                    </div>
                    <label class="openbio-team-check" onClick={(event) => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Select ${member.name} for combined review`}
                        checked={selection.selected().includes(member.id)}
                        onChange={() => selection.toggle(member.id)}
                      />
                    </label>
                  </div>
                )}
              </For>
            </section>
          </div>

          <Show when={selectedIds().length >= 1}>
            <footer class="openbio-team-drawer-footer" data-component="openbio-team-multiselect">
              <span class="openbio-home-multiselect-count">{selectedIds().length} selected</span>
              <button
                type="button"
                data-action="openbio-consult-selected"
                class="openbio-team-primary-action"
                onClick={() => choose({ kind: "specialists", ids: selectedIds() })}
              >
                {consultLabel()}
              </button>
              <button
                type="button"
                data-action="openbio-clear-selected"
                class="openbio-team-link"
                onClick={() => selection.clear()}
              >
                Clear
              </button>
            </footer>
          </Show>
        </aside>
      </Show>
      </Portal>
      <MeetingRecordingModal />
    </>
  )
}

function SpecialistCard(props: {
  member: VirtualTeamMember
  selected: boolean
  onSelect: () => void
  onToggle: () => void
}) {
  return (
    <div
      data-openbio-team-card={props.member.id}
      data-openbio-team-member={props.member.id}
      data-selected={props.selected ? "" : undefined}
      class="openbio-team-card"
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
      <VirtualTeamAvatar member={props.member} size={34} />
      <div class="min-w-0 flex-1">
        <div class="openbio-team-card-name">{props.member.name}</div>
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

export function OpenBioConsultChip(props: { controller: OpenBioPairController }) {
  const consult = createMemo(() => {
    if (props.controller.mode() !== "plan") return null
    return readConsult(props.controller.projectID())
  })
  const members = createMemo(() => {
    const value = consult()
    if (!value) return []
    if (value.kind === "director") return [getVirtualTeamMember("director")!]
    return getVirtualTeamMembers(value.ids)
  })
  const label = () => formatConsultChipLabel(consult())

  return (
    <Show when={consult()}>
      <div data-openbio-consult-chip data-consult-kind={consult()!.kind} class="openbio-consult-chip" role="status">
        <span class="openbio-consult-chip-avatars" aria-hidden="true">
          <For each={members()}>
            {(member) => (
              <span class="openbio-consult-chip-avatar">
                <VirtualTeamAvatar member={member} size={20} />
              </span>
            )}
          </For>
        </span>
        <span data-slot="openbio-consult-label" class="openbio-consult-chip-label">
          {label()}
        </span>
        <button
          type="button"
          data-action="openbio-clear-consult"
          class="openbio-consult-chip-clear"
          aria-label="Clear consult"
          onClick={() => {
            clearConsult(props.controller.projectID())
            requestPromptFocus()
          }}
        >
          ×
        </button>
      </div>
    </Show>
  )
}
