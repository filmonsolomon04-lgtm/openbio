import { For, Show } from "solid-js"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { useLanguage } from "@/context/language"
import type { OpenBioMode, OpenBioPairController } from "@/openbio/pair"

const MODES = [
  { value: "agent" as const, label: "openbio.mode.agent" as const },
  { value: "plan" as const, label: "openbio.mode.plan" as const },
  { value: "chat" as const, label: "openbio.mode.chat" as const },
] satisfies Array<{ value: OpenBioMode; label: "openbio.mode.agent" | "openbio.mode.plan" | "openbio.mode.chat" }>

export function OpenBioModeToggle(props: { controller: OpenBioPairController }) {
  const language = useLanguage()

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
  )
}
