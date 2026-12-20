import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { DateTime } from "luxon"
import { For, Match, Show, Switch, createMemo, createSignal, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import createPresence from "solid-presence"
import { PromptInputV2Composer } from "@/components/prompt-input-v2"
import { PromptProjectAddButton, type PromptProjectController } from "@/components/prompt-project-selector"
import { StatusPopoverV2 } from "@/components/status-popover"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useServerSync } from "@/context/server-sync"
import { useSync } from "@/context/sync"
import { useProviders } from "@/hooks/use-providers"
import { createHomeController } from "@/pages/home/home-controller"
import { createHomeSessionsController } from "@/pages/home/home-sessions-controller"
import { displayName } from "@/pages/layout/helpers"
import { Persist, persisted } from "@/utils/persist"
import { pathKey } from "@/utils/path-key"
import type { NewSessionDraftController } from "./new-session-draft-controller"
import type { NewSessionWorkspaceController } from "./new-session-workspace-controller"

const providerTipDismissalDuration = 30 * 24 * 60 * 60 * 1000

const WORKFLOWS = [
  {
    id: "clinical",
    title: "openbio.workflow.clinical.title",
    description: "openbio.workflow.clinical.description",
    prompt: "openbio.workflow.clinical.prompt",
  },
  {
    id: "regulatory",
    title: "openbio.workflow.regulatory.title",
    description: "openbio.workflow.regulatory.description",
    prompt: "openbio.workflow.regulatory.prompt",
  },
  {
    id: "nonclinical",
    title: "openbio.workflow.nonclinical.title",
    description: "openbio.workflow.nonclinical.description",
    prompt: "openbio.workflow.nonclinical.prompt",
  },
  {
    id: "cmc",
    title: "openbio.workflow.cmc.title",
    description: "openbio.workflow.cmc.description",
    prompt: "openbio.workflow.cmc.prompt",
  },
  {
    id: "heor",
    title: "openbio.workflow.heor.title",
    description: "openbio.workflow.heor.description",
    prompt: "openbio.workflow.heor.prompt",
  },
  {
    id: "audit",
    title: "openbio.workflow.audit.title",
    description: "openbio.workflow.audit.description",
    prompt: "openbio.workflow.audit.prompt",
  },
] as const

type WorkflowID = (typeof WORKFLOWS)[number]["id"]

export function NewSessionView(props: {
  input: NewSessionDraftController["input"]
  project: PromptProjectController
  workspace: NewSessionWorkspaceController
}) {
  return (
    <div class="@container relative flex flex-col min-h-0 h-full flex-1">
      <div
        data-component="session-new-design"
        class="relative flex-1 min-h-0 overflow-y-auto bg-v2-background-bg-deep"
      >
        <OpenBioProjectHeader directory={props.workspace.project.root()} />
        <div class="flex w-full flex-col items-start pb-16">
          <div data-component="openbio-session-canvas">
            <PromptInputV2Composer controller={props.input} />
            <Show when={props.project.empty()}>
              <PromptProjectAddButton controller={props.project} />
            </Show>
            <OpenBioWorkflowHub input={props.input} />
            <OpenBioRecentSessions class="mt-8" directory={props.workspace.project.root()} />
          </div>
        </div>
        <ProviderTip />
      </div>
    </div>
  )
}

function OpenBioProjectHeader(props: { directory: string }) {
  const sync = useSync()
  const name = createMemo(() => {
    const project = sync().project
    const projectName = project?.name?.trim()
    if (projectName) return projectName
    const directoryName = props.directory.split(/[\\/]/).filter(Boolean).at(-1)
    if (directoryName) return directoryName
    const fallback = project ? displayName(project) : ""
    if (fallback && fallback !== "/") return fallback
    return "OpenBio"
  })
  const initial = createMemo(() => name().trim().charAt(0).toUpperCase() || "O")
  return (
    <header data-component="openbio-landing-header" class="flex w-full items-center gap-3">
      <span data-component="openbio-program-monogram" aria-hidden="true">
        {initial()}
      </span>
      <div class="min-w-0">
        <h1 class="truncate">{name()}</h1>
      </div>
    </header>
  )
}

function OpenBioWorkflowHub(props: { input: NewSessionDraftController["input"] }) {
  const language = useLanguage()
  const prefill = (prompt: string) => {
    props.input.onInput(
      prompt,
      [{ type: "text" as const, content: prompt, start: 0, end: prompt.length }],
      prompt.length,
    )
    props.input.restoreFocus(prompt.length)
  }
  return (
    <section data-component="openbio-workflow-hub" aria-labelledby="openbio-workflow-heading">
      <h2 id="openbio-workflow-heading" data-component="openbio-workflow-heading">
        {language.t("openbio.workflows.heading")}
      </h2>
      <div data-component="openbio-workflow-grid">
        <For each={WORKFLOWS}>
          {(workflow) => (
            <button
              type="button"
              data-component="openbio-workflow-card"
              data-workflow={workflow.id}
              onClick={() => prefill(language.t(workflow.prompt))}
            >
              <span data-component="openbio-workflow-icon">
                <WorkflowGlyph name={workflow.id} />
              </span>
              <span data-component="openbio-workflow-title">{language.t(workflow.title)}</span>
              <span data-component="openbio-workflow-description">{language.t(workflow.description)}</span>
            </button>
          )}
        </For>
      </div>
    </section>
  )
}

function WorkflowGlyph(props: { name: WorkflowID }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <Switch>
        <Match when={props.name === "clinical"}>
          <path d="M20.8 5.6a5 5 0 0 0-7.1 0L12 7.3l-1.7-1.7a5 5 0 1 0-7.1 7.1L12 21l8.8-8.3a5 5 0 0 0 0-7.1Z" />
          <path d="M3.5 12h4l1.5-3 2 6 1.5-3h4" />
        </Match>
        <Match when={props.name === "regulatory"}>
          <path d="M7 3h7l4 4v14H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" />
          <path d="M14 3v4h4" />
          <path d="M9 13l2 2 3-4" />
        </Match>
        <Match when={props.name === "nonclinical"}>
          <path d="M9 3h6" />
          <path d="M10 3v6l-5 8a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-8V3" />
          <path d="M7.5 15h9" />
        </Match>
        <Match when={props.name === "cmc"}>
          <path d="M12 3 3 7.5l9 4.5 9-4.5L12 3Z" />
          <path d="m3 12 9 4.5 9-4.5" />
          <path d="m3 16.5 9 4.5 9-4.5" />
        </Match>
        <Match when={props.name === "heor"}>
          <path d="M4 20V5" />
          <path d="M4 20h16" />
          <path d="M8 17v-5" />
          <path d="M12 17V8" />
          <path d="M16 17v-7" />
        </Match>
        <Match when={props.name === "audit"}>
          <circle cx="11" cy="11" r="6" />
          <path d="m20 20-4.2-4.2" />
          <path d="M9 11h4" />
        </Match>
      </Switch>
    </svg>
  )
}

function OpenBioRecentSessions(props: { directory: string; class?: string }) {
  const language = useLanguage()
  const home = createHomeController()
  const sessions = createHomeSessionsController(home)
  const records = createMemo(() => {
    const key = pathKey(props.directory)
    return sessions.data
      .searchRecords()
      .filter((record) => pathKey(record.session.directory) === key)
      .slice(0, 6)
  })
  return (
    <Show when={records().length > 0}>
      <div data-component="openbio-recent-sessions" class={`${props.class ?? ""} flex flex-col gap-1`}>
        <div data-component="openbio-recent-heading">{language.t("openbio.recent.heading")}</div>
        <For each={records()}>
          {(record) => (
            <button
              type="button"
              data-component="openbio-recent-session"
              class="flex min-h-8 w-full min-w-0 items-center gap-3 rounded-[6px] px-2 text-left text-13-regular text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:outline-none"
              onClick={() => sessions.session.open(record.session)}
            >
              <span class="min-w-0 flex-1 truncate">{record.session.title || "Untitled session"}</span>
              <span data-component="openbio-recent-time" class="openbio-recent-time">
                {DateTime.fromMillis(record.session.time.updated ?? record.session.time.created).toFormat(
                  "LLL d, HH:mm",
                )}
              </span>
            </button>
          )}
        </For>
      </div>
    </Show>
  )
}

export function NewSessionStatus(props: { mount: Accessor<HTMLElement | null>; visible: Accessor<boolean> }) {
  const language = useLanguage()

  return (
    <Show when={props.mount()} keyed>
      {(mount) => (
        <Portal mount={mount}>
          <Show when={props.visible()}>
            <Tooltip placement="bottom" value={language.t("status.popover.trigger")}>
              <StatusPopoverV2 />
            </Tooltip>
          </Show>
        </Portal>
      )}
    </Show>
  )
}

function ProviderTip() {
  const language = useLanguage()
  const dialog = useDialog()
  const sdk = useSDK()
  const serverSync = useServerSync()
  const providers = useProviders(() => sdk().directory)
  const [persistedState, setPersistedState, , persistedReady] = persisted(
    Persist.global("new-session.provider-tip"),
    createStore({ dismissedAt: 0 }),
  )
  const visible = createMemo(
    () =>
      serverSync().child(sdk().directory)[0].provider_ready &&
      persistedReady() &&
      providers.paid().length === 0 &&
      Date.now() - persistedState.dismissedAt >= providerTipDismissalDuration,
  )
  const [ref, setRef] = createSignal<HTMLDivElement>()
  const presence = createPresence({
    show: visible,
    element: () => ref() ?? null,
  })
  const openProviders = () => {
    void import("@/components/dialog-connect-provider").then(({ DialogConnectProvider }) => {
      void dialog.show(() => <DialogConnectProvider directory={() => sdk().directory} />)
    })
  }

  return (
    <Show when={presence.present()}>
      <div class="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-10">
        <div
          ref={setRef}
          data-component="provider-tip"
          data-visible={visible()}
          class="group/provider-tip pointer-events-auto relative flex h-6 max-w-full items-center transition-[opacity,transform] duration-[250ms] ease-[cubic-bezier(0.215,0.61,0.355,1)] motion-reduce:transition-none"
          classList={{ "data-[visible=false]:animate-out fade-out slide-out-to-bottom-4": true }}
        >
          <button
            type="button"
            class="flex h-6 min-w-0 items-center rounded-[4px] pl-1.5 text-[13px] leading-none tracking-[-0.04px] text-v2-text-text-faint transition-[background-color,color] duration-150 ease-in-out hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-muted focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:text-v2-text-text-muted focus-visible:outline-none"
            onClick={openProviders}
          >
            <span class="truncate">{language.t("home.providerTip")}</span>
            <span class="flex size-6 shrink-0 items-center justify-center" aria-hidden="true">
              <IconV2 name="chevron-down" size="small" class="-rotate-90" />
            </span>
          </button>
          <TooltipV2
            class="hover-reveal absolute left-full top-0 flex h-6 w-7 items-center justify-end delay-0 duration-0 group-hover/provider-tip:delay-[250ms] group-hover/provider-tip:duration-150 group-hover/provider-tip:opacity-100 focus-within:delay-0 focus-within:duration-0 focus-within:opacity-100"
            placement="top"
            openDelay={1000}
            value={language.t("common.dismiss")}
          >
            <button
              type="button"
              class="flex size-6 items-center justify-center rounded-[4px] text-v2-icon-icon-muted transition-[background-color,color] duration-150 ease-in-out hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-icon-icon-base focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:text-v2-icon-icon-base focus-visible:outline-none"
              aria-label={language.t("common.dismiss")}
              onClick={() => setPersistedState("dismissedAt", Date.now())}
            >
              <IconV2 name="xmark-small" />
            </button>
          </TooltipV2>
        </div>
      </div>
    </Show>
  )
}
