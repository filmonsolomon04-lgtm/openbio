import { createMemo, For, Show } from "solid-js"
import type { Part as PartType, ToolPart } from "@opencode-ai/sdk/v2"
import { useLanguage } from "@/context/language"
import type { ParsedHuddlePromptMessage } from "./huddle-orchestrator"
import { VirtualTeamAvatar } from "./virtual-team-avatar"
import { VoiceListenButton } from "./voice-listen-button"
import {
  formatConsultRecipientLabel,
  getVirtualTeamMember,
  getVirtualTeamMembers,
  isVirtualTeamId,
  type VirtualTeamConsult,
  type VirtualTeamMember,
} from "./virtual-team"

export function virtualTeamTaskMember(part: PartType | undefined): VirtualTeamMember | undefined {
  if (!part || part.type !== "tool" || part.tool !== "task") return undefined
  const state = part.state as ToolPart["state"] & { metadata?: Record<string, unknown> }
  const input = (state.input ?? {}) as Record<string, unknown>
  const metadata = (state.metadata ?? {}) as Record<string, unknown>
  const candidates = [input.subagent_type, input.subagentType, metadata.subagent_type, metadata.subagentType]
  for (const value of candidates) {
    if (!isVirtualTeamId(value) || value === "director") continue
    return getVirtualTeamMember(value)
  }
  return undefined
}

type TaskStatusKey = "consulting" | "complete" | "interrupted" | "failed"

function taskStatus(part: ToolPart): { key: TaskStatusKey; label: string } {
  if (part.state.status === "pending" || part.state.status === "running") {
    return { key: "consulting", label: "Consulting…" }
  }
  if (part.state.status === "completed") {
    return { key: "complete", label: "Review complete" }
  }
  const metadata = ("metadata" in part.state ? part.state.metadata : undefined) as
    | Record<string, unknown>
    | undefined
  const error = typeof part.state.error === "string" ? part.state.error : ""
  if (metadata?.interrupted === true || /abort|cancel|interrupt/i.test(error)) {
    return { key: "interrupted", label: "Interrupted" }
  }
  return { key: "failed", label: "Failed" }
}

function taskFindings(part: ToolPart) {
  if (part.state.status === "completed") {
    const output = part.state.output ?? ""
    return output
      .replace(/^<task[^>]*>\s*/i, "")
      .replace(/<\/task>\s*$/i, "")
      .replace(/^<summary>[\s\S]*?<\/summary>\s*/i, "")
      .replace(/^<task_result>\s*/i, "")
      .replace(/\s*<\/task_result>$/i, "")
      .trim()
  }
  if (part.state.status === "error") return part.state.error.replace(/^Error:\s*/i, "").trim()
  return ""
}

export function VirtualTeamAssistantHeader(props: {
  member: VirtualTeamMember
  text?: string
  keyId?: string
}) {
  const language = useLanguage()
  return (
    <div
      data-component="openbio-assistant-header"
      data-openbio-agent={props.member.id}
      class="openbio-assistant-header"
    >
      <VirtualTeamAvatar member={props.member} size={30} />
      <div class="openbio-assistant-identity">
        <span class="openbio-assistant-name">{props.member.name}</span>
        <span class="openbio-assistant-role">{props.member.title}</span>
      </div>
      <span class="openbio-specialist-pill">AI Agent · read-only</span>
      <VoiceListenButton
        keyId={props.keyId ?? `${props.member.id}:assistant`}
        agentId={props.member.id}
        text={props.text ?? ""}
        label={language.t("openbio.voice.listenTo", { name: props.member.name })}
      />
    </div>
  )
}

export function VirtualTeamTaskCard(props: { part: ToolPart; member: VirtualTeamMember }) {
  const language = useLanguage()
  const status = createMemo(() => taskStatus(props.part))
  const findings = createMemo(() => taskFindings(props.part))
  return (
    <details
      data-component="openbio-specialist-card"
      data-openbio-specialist={props.member.id}
      data-openbio-task-status={status().key}
      class="openbio-specialist-card"
      open={status().key !== "consulting"}
    >
      <summary class="openbio-specialist-card-summary">
        <VirtualTeamAvatar member={props.member} size={34} />
        <div class="openbio-specialist-card-identity">
          <span class="openbio-specialist-card-name">{props.member.name}</span>
          <span class="openbio-specialist-card-role">{props.member.title}</span>
        </div>
        <span class="openbio-specialist-pill">AI Agent · read-only</span>
        <VoiceListenButton
          keyId={`specialist:${props.part.id}:${props.member.id}`}
          agentId={props.member.id}
          text={findings()}
          label={language.t("openbio.voice.listenTo", { name: props.member.name })}
        />
        <span
          data-openbio-specialist-status={status().key}
          class="openbio-specialist-status"
          classList={{
            "openbio-specialist-status-running": status().key === "consulting",
            "openbio-specialist-status-complete": status().key === "complete",
            "openbio-specialist-status-interrupted": status().key === "interrupted",
            "openbio-specialist-status-failed": status().key === "failed",
          }}
        >
          {status().label}
        </span>
        <span class="openbio-specialist-chevron" aria-hidden="true">
          ▾
        </span>
      </summary>
      <div class="openbio-specialist-card-body">
        <Show
          when={findings()}
          fallback={
            <div class="openbio-specialist-findings openbio-specialist-findings-empty">
              {status().key === "consulting"
                ? `${props.member.name} is reviewing the request…`
                : "No specialist findings were returned."}
            </div>
          }
        >
          <div data-slot="openbio-specialist-findings" class="openbio-specialist-findings">
            {findings()}
          </div>
        </Show>
      </div>
    </details>
  )
}

function huddleModeLabelKey(mode: ParsedHuddlePromptMessage["mode"]) {
  if (mode === "mock-fda-pre-ind") return "openbio.huddle.mode.mockFdaPreInd" as const
  if (mode === "mock-fda-type-c") return "openbio.huddle.mode.mockFdaTypeC" as const
  if (mode === "mock-ema-sa") return "openbio.huddle.mode.mockEmaSa" as const
  return "openbio.huddle.mode.strategy" as const
}

export function HuddlePromptUserBubble(props: {
  parsed: ParsedHuddlePromptMessage
  partID?: string
}) {
  const language = useLanguage()
  const member = () =>
    props.parsed.agentId && isVirtualTeamId(props.parsed.agentId)
      ? getVirtualTeamMember(props.parsed.agentId)
      : undefined
  const label = () =>
    language.t("openbio.huddle.archivedPill", {
      mode: language.t(huddleModeLabelKey(props.parsed.mode)),
      topic: props.parsed.topic,
    })
  return (
    <div
      data-component="user-message"
      data-timeline-part-id={props.partID}
      data-openbio-huddle-message
      class="openbio-huddle-archived-message-wrap"
    >
      <div data-slot="user-message-body">
        <div data-slot="user-message-text" class="openbio-huddle-archived-message">
          <div data-testid="openbio-huddle-archived-pill" class="openbio-huddle-archived-pill">
            <span class="openbio-huddle-archived-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none">
                <path
                  d="M4.5 7.5h8.5a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H4.5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2Z"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
                <path
                  d="m15 11 3.6-2.4a1 1 0 0 1 1.55.83v5.14a1 1 0 0 1-1.55.83L15 13"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linejoin="round"
                />
              </svg>
            </span>
            <span class="openbio-huddle-archived-label">{label()}</span>
          </div>
          <div data-testid="openbio-huddle-archived-focus" class="openbio-huddle-archived-focus">
            {props.parsed.question || props.parsed.topic}
          </div>
          <Show when={member()}>
            {(resolved) => (
              <div class="openbio-huddle-archived-meta">
                <span>{language.t("openbio.huddle.archivedSpeaker", { name: resolved().name })}</span>
                <span>{language.t("openbio.huddle.readOnlyBadge")}</span>
              </div>
            )}
          </Show>
        </div>
      </div>
    </div>
  )
}

export function VirtualTeamConsultRecipientBadge(props: { consult: VirtualTeamConsult }) {
  const members = createMemo(() => {
    if (props.consult.kind === "director") return [getVirtualTeamMember("director")!]
    return getVirtualTeamMembers(props.consult.ids)
  })
  return (
    <div class="openbio-consult-recipient-wrap">
      <span
        data-component="openbio-user-consult-badge"
        data-openbio-consult-kind={props.consult.kind}
        class="openbio-consult-recipient"
      >
        <span class="openbio-consult-recipient-avatars" aria-hidden="true">
          <For each={members()}>
            {(member) => (
              <span class="openbio-consult-recipient-avatar">
                <VirtualTeamAvatar member={member} size={18} />
              </span>
            )}
          </For>
        </span>
        <span class="openbio-consult-recipient-label">{formatConsultRecipientLabel(props.consult)}</span>
      </span>
    </div>
  )
}
