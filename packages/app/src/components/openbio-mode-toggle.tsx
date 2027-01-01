import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import {
  collectAgentSummary,
  formatAgentReviewPrompt,
  queuePromptPrefill,
  type HandoffLabels,
} from "@/openbio/handoff"
import type { OpenBioMode, OpenBioPairController } from "@/openbio/pair"
import { OpenBioUploadButton } from "@/openbio/upload-button"
import { isPlanFamilyAgent } from "@/openbio/virtual-team"

const MODES = [
  { value: "agent" as const, label: "openbio.mode.agent" as const },
  { value: "plan" as const, label: "openbio.mode.plan" as const },
  { value: "chat" as const, label: "openbio.mode.chat" as const },
] satisfies Array<{ value: OpenBioMode; label: "openbio.mode.agent" | "openbio.mode.plan" | "openbio.mode.chat" }>

export function OpenBioModeToggle(props: { controller: OpenBioPairController }) {
  const language = useLanguage()
  const sync = useSync()
  const sdk = useSDK()
  const [pulling, setPulling] = createSignal(false)
  const labels = (): HandoffLabels => ({
    planToAgentPrefix: language.t("openbio.handoff.planToAgentPrefix"),
    reviewTitle: language.t("openbio.handoff.agentToPlanTitle"),
    filesModified: language.t("openbio.handoff.filesModified"),
    reviewFooter: language.t("openbio.handoff.agentToPlanFooter"),
    emptySummary: language.t("openbio.handoff.emptySummary"),
  })

  const agentSessionID = createMemo(() => {
    if (props.controller.mode() !== "plan" || props.controller.isDraft()) return undefined
    const id = props.controller.pair().agent
    if (!id) return undefined
    const agent = sync().session.get(id)?.agent
    if (agent === "chat" || isPlanFamilyAgent(agent)) return undefined
    return id
  })
  const hasAgentSummary = createMemo(() => {
    const id = agentSessionID()
    if (!id) return false
    return (sync().data.message[id] ?? []).some((message) => message.role === "assistant")
  })

  createEffect(() => {
    const id = agentSessionID()
    if (!id || sync().data.message[id] !== undefined) return
    void sync().session.sync(id).catch(() => undefined)
  })

  const pullAgentSummary = async () => {
    const agentID = props.controller.pair().agent
    const planID = props.controller.pair().plan
    if (!agentID || !planID || pulling()) return
    setPulling(true)
    try {
      const summary = await collectAgentSummary({
        sessionID: agentID,
        messages: () => sync().data.message[agentID],
        parts: (messageID) => sync().data.part[messageID],
        diffs: () => sync().data.session_diff[agentID],
        syncMessages: () => sync().session.sync(agentID),
        fetchDiff: async () =>
          (await sdk().client.session.diff({ sessionID: agentID })).data ?? [],
      })
      queuePromptPrefill(
        planID,
        formatAgentReviewPrompt({ summary: summary.summary, files: summary.files, labels: labels() }),
      )
    } finally {
      setPulling(false)
    }
  }

  return (
    <div class="flex min-h-7 items-center justify-between gap-2 px-1" data-component="openbio-mode-toggle">
      <div
        role="group"
        aria-label={language.t("openbio.mode.label")}
        class="inline-flex items-center rounded-full border border-v2-border-border-base bg-v2-background-bg-base p-0.5"
      >
        <For each={MODES}>
          {(mode) => {
            const active = () => props.controller.mode() === mode.value
            return (
              <button
                type="button"
                data-openbio-mode={mode.value}
                aria-pressed={active()}
                class="rounded-full px-3 py-1 text-[12px] leading-4 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-v2-border-border-focus"
                classList={{
                  "bg-v2-background-bg-contrast text-v2-icon-icon-contrast": active(),
                  "text-v2-text-text-muted hover:text-v2-text-text-base": !active(),
                }}
                onClick={() => void props.controller.select(mode.value)}
              >
                {language.t(mode.label)}
              </button>
            )
          }}
        </For>
      </div>
      <div class="inline-flex min-w-0 items-center gap-1">
        <Show when={props.controller.mode() !== "chat"}>
          <OpenBioUploadButton />
        </Show>
        <Show when={agentSessionID() && hasAgentSummary()}>
          <ButtonV2
            data-action="openbio-pull-agent-summary"
            type="button"
            variant="ghost-muted"
            size="normal"
            icon="edit"
            disabled={pulling()}
            onClick={() => void pullAgentSummary()}
          >
            {language.t("openbio.handoff.pullAgentSummary")}
          </ButtonV2>
        </Show>
        <Show
          when={
            !props.controller.isDraft() &&
            props.controller.mode() === "plan" &&
            props.controller.pair().plan
          }
        >
          <ButtonV2
            data-action="openbio-new-plan"
            type="button"
            variant="ghost-muted"
            size="normal"
            icon="edit"
            onClick={() => void props.controller.newPlan()}
          >
            {language.t("openbio.mode.newPlan")}
          </ButtonV2>
        </Show>
        <Show
          when={
            !props.controller.isDraft() &&
            props.controller.mode() === "chat" &&
            props.controller.pair().chat
          }
        >
          <ButtonV2
            data-action="openbio-new-chat"
            type="button"
            variant="ghost-muted"
            size="normal"
            icon="edit"
            onClick={() => void props.controller.newChat()}
          >
            {language.t("openbio.mode.newChat")}
          </ButtonV2>
        </Show>
      </div>
    </div>
  )
}
