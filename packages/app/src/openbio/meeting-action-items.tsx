import { For } from "solid-js"
import { useLanguage } from "@/context/language"
import {
  formatActionItemAgentPrompt,
  type SpecialistActionItem,
  type SpecialistActionPriority,
} from "./meeting-minutes"
import { formatPlanToAgentPrompt, type HandoffLabels } from "./handoff"
import { useOpenBioPair } from "./pair"
import { getVirtualTeamMember, isVirtualTeamId } from "./virtual-team"
import { VirtualTeamAvatar } from "./virtual-team-avatar"
import { requestVirtualTeamConsult } from "./virtual-team-state"

function priorityKey(priority: SpecialistActionPriority) {
  if (priority === "High") return "openbio.meeting.priority.high" as const
  if (priority === "Low") return "openbio.meeting.priority.low" as const
  return "openbio.meeting.priority.medium" as const
}

export function MeetingActionItems(props: { items: SpecialistActionItem[]; messageID?: string }) {
  const language = useLanguage()
  const openbio = useOpenBioPair()

  const labels = (): HandoffLabels => ({
    planToAgentPrefix: language.t("openbio.handoff.planToAgentPrefix"),
    reviewTitle: language.t("openbio.handoff.agentToPlanTitle"),
    filesModified: language.t("openbio.handoff.filesModified"),
    reviewFooter: language.t("openbio.handoff.agentToPlanFooter"),
    emptySummary: language.t("openbio.handoff.emptySummary"),
  })

  const brief = (item: SpecialistActionItem) => {
    if (!isVirtualTeamId(item.agentId)) return
    void requestVirtualTeamConsult(
      { kind: "specialists", ids: [item.agentId] },
      { prefill: item.suggestedPrompt || item.detail || item.title },
    )
  }

  const sendToAgent = (item: SpecialistActionItem) => {
    const prompt = formatPlanToAgentPrompt(formatActionItemAgentPrompt(item), labels())
    void openbio.select("agent", prompt)
  }

  return (
    <section
      data-testid="openbio-meeting-action-items"
      data-message-id={props.messageID}
      class="openbio-meeting-action-items"
      aria-label={language.t("openbio.meeting.actionItemsTitle")}
    >
      <header class="openbio-meeting-action-items-header">
        <span class="openbio-meeting-action-items-title">
          {language.t("openbio.meeting.actionItemsTitle")}
        </span>
        <span class="openbio-meeting-action-items-count">{props.items.length}</span>
      </header>

      <div class="openbio-meeting-action-items-list">
        <For each={props.items}>
          {(item) => {
            const member = getVirtualTeamMember(item.agentId)
            return (
              <article
                data-testid="openbio-action-item"
                data-agent-id={item.agentId}
                data-priority={item.priority}
                class="openbio-action-item"
              >
                <div class="openbio-action-item-head">
                  {member ? <VirtualTeamAvatar member={member} size={30} /> : null}
                  <div class="min-w-0 flex-1">
                    <div class="openbio-action-item-identity">
                      <span class="openbio-action-item-name">{member?.name ?? item.specialistName}</span>
                      <span class="openbio-action-item-role">{member?.title ?? item.agentId}</span>
                      <span
                        class="openbio-action-priority"
                        data-priority={item.priority}
                      >
                        {language.t(priorityKey(item.priority))}
                      </span>
                    </div>
                    <div class="openbio-action-item-title">{item.title}</div>
                    <div class="openbio-action-item-detail">{item.detail}</div>
                  </div>
                </div>
                <div class="openbio-action-item-actions">
                  <button
                    type="button"
                    data-testid="openbio-action-brief-btn"
                    data-agent-id={item.agentId}
                    class="openbio-action-btn openbio-action-btn-primary"
                    onClick={() => brief(item)}
                  >
                    {language.t("openbio.meeting.brief", {
                      name: member?.name ?? item.specialistName,
                    })}
                  </button>
                  <button
                    type="button"
                    data-testid="openbio-action-agent-btn"
                    data-agent-id={item.agentId}
                    class="openbio-action-btn"
                    onClick={() => sendToAgent(item)}
                  >
                    {language.t("openbio.handoff.sendToAgent")}
                  </button>
                </div>
              </article>
            )
          }}
        </For>
      </div>
    </section>
  )
}
