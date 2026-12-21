import { useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useLanguage } from "@/context/language"
import { useLocal } from "@/context/local"
import { useSDK } from "@/context/sdk"
import { useServer } from "@/context/server"
import { useSync } from "@/context/sync"
import { useTabs } from "@/context/tabs"
import { normalizeSessionInfo } from "@/utils/session"
import { sessionHref } from "@/utils/session-route"
import { Identifier } from "@/utils/id"
import { formatActionItemAgentPrompt, type SpecialistActionItem } from "./meeting-minutes"
import { formatPlanToAgentPrompt, queuePromptPrefill, type HandoffLabels } from "./handoff"
import { readPair, useOpenBioMode, writePair } from "./pair"
import { useTeamHuddlePanel, createHuddleEntry, createHuddleState, HUDDLE_PRESET_CLINICAL_STATS, HUDDLE_PRESET_CORE_STRATEGY, HUDDLE_SPECIALIST_IDS, validateHuddleRoster, type HuddleTileStatus, type HuddleTranscriptEntry } from "./huddle-state"
import { runHuddleRound } from "./huddle-orchestrator"
import { HuddleTile, type HuddleTileReplayState } from "./huddle-tile"
import { VirtualTeamAvatar } from "./virtual-team-avatar"
import {
  getVirtualTeamMember,
  isVirtualTeamId,
  type VirtualTeamId,
  type VirtualTeamMember,
} from "./virtual-team"
import { requestVirtualTeamConsult } from "./virtual-team-state"
import { VoiceBriefButton } from "./voice-brief-button"
import { VoiceListenButton } from "./voice-listen-button"
import { activeAgentId, activeAudioLevel, ensureVoiceStatus, speakMessage, stopSpeaking, voiceState } from "./voice-state"

type HuddleTab = "transcript" | "actions"

function createAbortError() {
  if (typeof DOMException !== "undefined") return new DOMException("Huddle round stopped", "AbortError")
  const error = new Error("Huddle round stopped")
  error.name = "AbortError"
  return error
}

function formatTimestamp(timestamp: number, locale: string) {
  try {
    return new Date(timestamp).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
  } catch {
    return ""
  }
}

export function TeamHuddleView() {
  const language = useLanguage()
  const local = useLocal()
  const sdk = useSDK()
  const server = useServer()
  const sync = useSync()
  const tabs = useTabs()
  const navigate = useNavigate()
  const params = useParams<{ id?: string }>()
  const [search] = useSearchParams<{ draftId?: string }>()
  const openbioMode = useOpenBioMode()
  const panel = useTeamHuddlePanel()
  const huddle = createHuddleState()
  const [ui, setUi] = createStore<{
    inputText: string
    activeTab: HuddleTab
    running: boolean
  }>({
    inputText: "",
    activeTab: "transcript",
    running: false,
  })

  let inputRef: HTMLTextAreaElement | undefined
  let roundAbort: AbortController | null = null
  let wasOpen = false

  const projectName = createMemo(() => {
    const project = sync().project as { name?: string; worktree?: string } | undefined
    const name = project?.name?.trim()
    if (name) return name
    const directoryName = project?.worktree?.split(/[\\/]/).filter(Boolean).at(-1)
    return directoryName || language.t("openbio.huddle.projectFallback")
  })

  const topicLabel = createMemo(() => huddle.state.topic.trim() || language.t("openbio.huddle.defaultTopic"))

  const errorText = createMemo(() => {
    const error = huddle.state.error
    if (!error) return ""
    if (error === "too-few") return language.t("openbio.huddle.error.tooFew")
    if (error === "too-many") return language.t("openbio.huddle.error.tooMany")
    if (error === "invalid") return language.t("openbio.huddle.error.invalid")
    return error
  })

  const activeVoiceAgent = createMemo(() =>
    voiceState.playbackPhase !== "idle" ? activeAgentId() : null,
  )

  const stopRound = () => {
    const abort = roundAbort
    roundAbort = null
    abort?.abort()
    stopSpeaking()
  }

  const leaveHuddle = () => {
    stopRound()
    stopSpeaking()
    huddle.end()
    panel.closeHuddle()
  }

  createEffect(() => {
    const open = panel.open()
    if (open && !wasOpen) {
      huddle.reset()
      setUi({ inputText: "", activeTab: "transcript", running: false })
      void ensureVoiceStatus()
    }
    if (!open && wasOpen) {
      stopRound()
      stopSpeaking()
    }
    wasOpen = open
  })

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !panel.open()) return
      event.preventDefault()
      leaveHuddle()
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  onCleanup(() => {
    stopRound()
    stopSpeaking()
  })

  const latestStatementFor = (agentId: VirtualTeamId) =>
    huddle.state.entries
      .filter((entry) => entry.role === "specialist" && entry.agentId === agentId && entry.text.trim())
      .at(-1)

  const effectiveTileStatus = (agentId: VirtualTeamId): HuddleTileStatus => {
    if (activeVoiceAgent() === agentId) return "speaking"
    return huddle.state.tileStates[agentId] ?? "idle"
  }

  const replayStateFor = (agentId: VirtualTeamId): HuddleTileReplayState => {
    if (activeVoiceAgent() !== agentId) return "idle"
    return voiceState.playbackPhase === "loading" ? "loading" : "playing"
  }

  const replayStatement = (agentId: VirtualTeamId) => {
    const latest = latestStatementFor(agentId)
    if (!latest) return
    void speakMessage({
      key: `huddle-replay:${agentId}:${latest.id}`,
      agentId,
      text: latest.text,
    })
  }

  const createPlanSession = async (projectID: string | undefined) => {
    const created = normalizeSessionInfo(
      await sdk().api.session.create({
        agent: "plan",
        location: { directory: sdk().directory },
      }),
    )
    sync().session.remember(created)
    if (projectID) writePair(projectID, { ...readPair(projectID), plan: created.id })
    return created.id
  }

  const ensurePlanSession = async () => {
    const projectID = openbioMode.projectID()
    const existing = projectID ? readPair(projectID).plan : openbioMode.pair().plan
    if (existing) return existing
    return await createPlanSession(projectID)
  }

  const readCompletedReply = (sessionID: string, messageID: string) => {
    const messages = sync().data.message[sessionID] ?? []
    const assistant = messages.find((message) => {
      if (message.role !== "assistant") return false
      return (message as typeof message & { parentID?: string }).parentID === messageID
    })
    if (!assistant) return undefined
    const info = assistant as typeof assistant & {
      time?: { completed?: number }
      error?: unknown
    }
    if (info.error) {
      const reason =
        typeof info.error === "string"
          ? info.error
          : typeof info.error === "object" && info.error && "message" in info.error
            ? String((info.error as { message?: unknown }).message ?? "")
            : ""
      return { error: reason || language.t("openbio.huddle.error.replyFailed") }
    }
    if (!info.time?.completed) return undefined
    const parts = sync().data.part[assistant.id] ?? []
    const text = parts
      .flatMap((part) =>
        part.type === "text" && !part.synthetic && !part.ignored && part.text.trim() ? [part.text.trim()] : [],
      )
      .join("\n\n")
      .trim()
    if (!text) return undefined
    return { text }
  }

  const waitForAssistantReply = (sessionID: string, messageID: string, signal?: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setInterval> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearInterval(timer)
        timer = undefined
        signal?.removeEventListener("abort", onAbort)
      }
      const check = () => {
        if (settled) return
        const result = readCompletedReply(sessionID, messageID)
        if (!result) return
        settled = true
        cleanup()
        if ("error" in result) reject(new Error(result.error))
        else resolve(result.text)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(createAbortError())
      }
      if (signal?.aborted) {
        reject(createAbortError())
        return
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      timer = setInterval(check, 25)
      check()
    })

  const executeTurn = async (input: {
    specialist: VirtualTeamMember
    prompt: string
    signal?: AbortSignal
  }) => {
    const sessionID = await ensurePlanSession()
    if (input.signal?.aborted) throw createAbortError()
    const currentModel = local.model.current()
    if (!currentModel) throw new Error(language.t("openbio.huddle.error.modelUnavailable"))
    const messageID = Identifier.ascending("message")
    await sdk().api.session.prompt({
      sessionID,
      id: messageID,
      agent: input.specialist.id,
      model: { providerID: currentModel.provider.id, modelID: currentModel.id },
      variant: local.model.variant.current(),
      text: input.prompt,
      legacyParts: [{ type: "text", text: input.prompt }],
    })
    if (input.signal?.aborted) throw createAbortError()
    return await waitForAssistantReply(sessionID, messageID, input.signal)
  }

  const startHuddle = () => {
    if (!huddle.start()) return
    setUi({ activeTab: "transcript", inputText: "", running: false })
    void ensureVoiceStatus()
    inputRef?.focus()
  }

  const askTeam = async () => {
    if (ui.running) return
    const message = ui.inputText.trim()
    if (!message) return
    if (huddle.state.status === "setup" && !huddle.start()) return
    if (huddle.state.status !== "active") return
    const priorTurns = huddle.state.entries.map((entry) => ({ ...entry }))
    const userEntry = createHuddleEntry({
      role: "user",
      speakerName: language.t("openbio.huddle.you"),
      text: message,
      status: "complete",
    })
    huddle.addEntry(userEntry)
    setUi({ inputText: "", activeTab: "transcript", running: true })
    huddle.setError(null)
    huddle.setStatus("running_turn")
    for (const id of huddle.state.roster) huddle.setTileState(id, "idle")

    const abort = new AbortController()
    roundAbort = abort
    const result = await runHuddleRound({
      topic: huddle.state.topic,
      userMessage: message,
      roster: huddle.state.roster,
      priorTurns,
      includeWrapUp: huddle.state.wrapUp,
      audioEnabled: huddle.state.audioEnabled,
      executeTurn: (turn) => executeTurn(turn),
      speakTurn: ({ specialist, entry, text }) =>
        speakMessage({ key: entry.id, agentId: specialist.id, text }),
      onEntry: (entry) => huddle.addEntry(entry),
      onActionItems: (items) => huddle.setActionItems(items),
      onTurnState: (agentId, status) => huddle.setTileState(agentId, status),
      onActiveAgent: (agentId) => huddle.setActiveAgent(agentId),
      onError: (message) => huddle.setError(message),
      signal: abort.signal,
    })
    if (roundAbort === abort) roundAbort = null
    huddle.setActiveAgent(null)
    huddle.setError(result.error ?? null)
    for (const id of huddle.state.roster) {
      const status = huddle.state.tileStates[id]
      if (status === "thinking" || status === "speaking") {
        huddle.setTileState(id, latestStatementFor(id) ? "spoken" : "idle")
      }
    }
    if (panel.open()) huddle.setStatus("active")
    setUi("running", false)
  }

  const closeForHandoff = () => {
    stopRound()
    stopSpeaking()
    huddle.end()
    panel.closeHuddle()
  }

  const briefItem = (item: SpecialistActionItem) => {
    if (!isVirtualTeamId(item.agentId)) return
    closeForHandoff()
    void requestVirtualTeamConsult(
      { kind: "specialists", ids: [item.agentId] },
      { prefill: item.suggestedPrompt || item.detail || item.title },
    )
  }

  const labels = (): HandoffLabels => ({
    planToAgentPrefix: language.t("openbio.handoff.planToAgentPrefix"),
    reviewTitle: language.t("openbio.handoff.agentToPlanTitle"),
    filesModified: language.t("openbio.handoff.filesModified"),
    reviewFooter: language.t("openbio.handoff.agentToPlanFooter"),
    emptySummary: language.t("openbio.handoff.emptySummary"),
  })

  const openSession = (sessionID: string) => {
    if (params.id === sessionID) return
    if (search.draftId) {
      tabs.promoteDraft(search.draftId, { server: server.key, sessionId: sessionID })
      return
    }
    if (params.id) {
      tabs.replaceSessionTab({ server: server.key, from: params.id, to: sessionID })
      return
    }
    navigate(sessionHref(server.key, sessionID))
  }

  const sendItemToAgent = (item: SpecialistActionItem) => {
    const prompt = formatPlanToAgentPrompt(formatActionItemAgentPrompt(item), labels())
    const projectID = openbioMode.projectID()
    closeForHandoff()
    void (async () => {
      const current = projectID ? readPair(projectID) : {}
      if (current.agent) {
        try {
          await sdk().api.session.get({ sessionID: current.agent })
          queuePromptPrefill(current.agent, prompt)
          openSession(current.agent)
          return
        } catch {
          // Stale pair link: fall through and create a fresh Agent session.
        }
      }
      const created = normalizeSessionInfo(
        await sdk().api.session.create({
          agent: "build",
          location: { directory: sdk().directory },
        }),
      )
      sync().session.remember(created)
      if (projectID) writePair(projectID, { ...current, agent: created.id })
      queuePromptPrefill(created.id, prompt)
      openSession(created.id)
    })()
  }

  const canStart = () => validateHuddleRoster(huddle.state.roster).ok

  return (
    <Portal>
      <Show when={panel.open()}>
        <div class="openbio-huddle-backdrop" data-openbio-huddle-backdrop>
          <section
            data-testid="openbio-huddle-view"
            class="openbio-huddle-view"
            role="dialog"
            aria-modal="true"
            aria-labelledby="openbio-huddle-title"
          >
            <header class="openbio-huddle-topbar">
              <div class="openbio-huddle-topbar-title">
                <span class="openbio-huddle-mark" aria-hidden="true">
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
                <div class="min-w-0">
                  <h1 id="openbio-huddle-title" data-testid="openbio-huddle-title">
                    {topicLabel()}
                  </h1>
                  <div class="openbio-huddle-topbar-sub">
                    <span>{projectName()}</span>
                    <span class="openbio-huddle-dot" aria-hidden="true" />
                    <span class="openbio-huddle-readonly-badge">
                      {language.t("openbio.huddle.readOnlyPlanBadge")}
                    </span>
                  </div>
                </div>
              </div>
              <div class="openbio-huddle-topbar-actions">
                <button
                  type="button"
                  data-testid="openbio-huddle-audio-toggle"
                  class="openbio-huddle-audio-toggle"
                  classList={{ "openbio-huddle-audio-toggle-on": huddle.state.audioEnabled }}
                  aria-pressed={huddle.state.audioEnabled}
                  onClick={() => {
                    huddle.setAudioEnabled(!huddle.state.audioEnabled)
                    if (huddle.state.audioEnabled) return
                    stopSpeaking()
                  }}
                >
                  <span class="openbio-huddle-audio-dot" aria-hidden="true" />
                  {language.t("openbio.huddle.speakTurnsAloud")}
                </button>
                <button
                  type="button"
                  data-testid="openbio-huddle-leave-btn"
                  class="openbio-huddle-leave"
                  onClick={leaveHuddle}
                >
                  {language.t("openbio.huddle.leave")}
                </button>
              </div>
            </header>

            <Show
              when={huddle.state.status !== "setup"}
              fallback={
                <div class="openbio-huddle-setup" data-testid="openbio-huddle-setup">
                  <div class="openbio-huddle-setup-inner">
                    <div class="openbio-huddle-setup-head">
                      <h2>{language.t("openbio.huddle.setupTitle")}</h2>
                      <p>{language.t("openbio.huddle.setupCopy")}</p>
                    </div>

                    <div class="openbio-huddle-presets">
                      <span class="openbio-huddle-field-label">
                        {language.t("openbio.huddle.lineupPresets")}
                      </span>
                      <div class="openbio-huddle-preset-row">
                        <button
                          type="button"
                          data-testid="openbio-huddle-preset-core"
                          class="openbio-huddle-preset"
                          onClick={() => huddle.setRoster(HUDDLE_PRESET_CORE_STRATEGY)}
                        >
                          {language.t("openbio.huddle.preset.coreStrategy")}
                        </button>
                        <button
                          type="button"
                          data-testid="openbio-huddle-preset-clinical"
                          class="openbio-huddle-preset"
                          onClick={() => huddle.setRoster(HUDDLE_PRESET_CLINICAL_STATS)}
                        >
                          {language.t("openbio.huddle.preset.clinicalStats")}
                        </button>
                      </div>
                    </div>

                    <div class="openbio-huddle-roster">
                      <div class="openbio-huddle-roster-head">
                        <span class="openbio-huddle-field-label">
                          {language.t("openbio.huddle.pickSpecialists")}
                        </span>
                        <span class="openbio-huddle-roster-count" data-testid="openbio-huddle-roster-count">
                          {language.t("openbio.huddle.selectedCount", { count: huddle.state.roster.length })}
                        </span>
                      </div>
                      <div class="openbio-huddle-roster-grid">
                        <For each={HUDDLE_SPECIALIST_IDS}>
                          {(id) => {
                            const member = getVirtualTeamMember(id)!
                            const checked = () => huddle.state.roster.includes(id)
                            const disabled = () => !checked() && huddle.state.roster.length >= 4
                            return (
                              <label
                                data-testid="openbio-huddle-specialist"
                                data-agent-id={id}
                                data-selected={checked() ? "true" : "false"}
                                class="openbio-huddle-roster-card"
                                classList={{
                                  "openbio-huddle-roster-card-selected": checked(),
                                  "openbio-huddle-roster-card-disabled": disabled(),
                                }}
                              >
                                <input
                                  type="checkbox"
                                  data-testid="openbio-huddle-specialist-checkbox"
                                  data-agent-id={id}
                                  checked={checked()}
                                  disabled={disabled()}
                                  onChange={() => huddle.toggleSpecialist(id)}
                                />
                                <VirtualTeamAvatar member={member} size={34} />
                                <span class="min-w-0">
                                  <span class="openbio-huddle-roster-name">{member.name}</span>
                                  <span class="openbio-huddle-roster-role">{member.title}</span>
                                </span>
                              </label>
                            )
                          }}
                        </For>
                      </div>
                    </div>

                    <div class="openbio-huddle-setup-field">
                      <label for="openbio-huddle-topic-input" class="openbio-huddle-field-label">
                        {language.t("openbio.huddle.topicLabel")}
                      </label>
                      <input
                        id="openbio-huddle-topic-input"
                        data-testid="openbio-huddle-topic-input"
                        class="openbio-huddle-topic-input"
                        value={huddle.state.topic}
                        placeholder={language.t("openbio.huddle.topicPlaceholder")}
                        onInput={(event) => huddle.setTopic(event.currentTarget.value)}
                      />
                    </div>

                    <label class="openbio-huddle-wrapup-toggle">
                      <input
                        type="checkbox"
                        data-testid="openbio-huddle-wrapup-toggle"
                        checked={huddle.state.wrapUp}
                        onChange={(event) => huddle.setWrapUp(event.currentTarget.checked)}
                      />
                      <span>
                        <span class="openbio-huddle-wrapup-title">
                          {language.t("openbio.huddle.wrapUpLabel")}
                        </span>
                        <span class="openbio-huddle-wrapup-copy">
                          {language.t("openbio.huddle.wrapUpCopy")}
                        </span>
                      </span>
                    </label>

                    <Show when={errorText()}>
                      <div role="alert" class="openbio-huddle-error">
                        {errorText()}
                      </div>
                    </Show>

                    <div class="openbio-huddle-setup-actions">
                      <button
                        type="button"
                        data-testid="openbio-huddle-start-btn"
                        class="openbio-huddle-primary-btn"
                        disabled={!canStart()}
                        onClick={startHuddle}
                      >
                        {language.t("openbio.huddle.start")}
                      </button>
                    </div>
                  </div>
                </div>
              }
            >
              <div class="openbio-huddle-main">
                <section class="openbio-huddle-stage-column" aria-label={language.t("openbio.huddle.stageLabel")}>
                  <div class="openbio-huddle-grid" data-count={huddle.state.roster.length}>
                    <For each={huddle.state.roster}>
                      {(id) => {
                        const member = getVirtualTeamMember(id)!
                        const latest = () => latestStatementFor(id)
                        return (
                          <HuddleTile
                            member={member}
                            status={effectiveTileStatus(id)}
                            audioLevel={effectiveTileStatus(id) === "speaking" ? activeAudioLevel() : 0}
                            canReplay={Boolean(latest())}
                            replayState={replayStateFor(id)}
                            onReplay={() => replayStatement(id)}
                            onStop={() => stopSpeaking()}
                          />
                        )
                      }}
                    </For>
                  </div>

                  <div class="openbio-huddle-control-bar">
                    <VoiceBriefButton
                      disabled={ui.running}
                      onTranscript={(text) => {
                        setUi("inputText", ui.inputText ? `${ui.inputText} ${text}` : text)
                        inputRef?.focus()
                      }}
                    />
                    <textarea
                      ref={inputRef}
                      data-testid="openbio-huddle-input"
                      class="openbio-huddle-input"
                      rows={1}
                      value={ui.inputText}
                      disabled={ui.running}
                      placeholder={language.t("openbio.huddle.inputPlaceholder")}
                      onInput={(event) => setUi("inputText", event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.shiftKey) return
                        event.preventDefault()
                        void askTeam()
                      }}
                    />
                    <Show
                      when={ui.running}
                      fallback={
                        <button
                          type="button"
                          data-testid="openbio-huddle-send-btn"
                          class="openbio-huddle-primary-btn openbio-huddle-send-btn"
                          disabled={!ui.inputText.trim()}
                          onClick={() => void askTeam()}
                        >
                          {language.t("openbio.huddle.askTeam")}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        data-testid="openbio-huddle-stop-btn"
                        class="openbio-huddle-stop-btn"
                        onClick={stopRound}
                      >
                        {language.t("openbio.voice.stop")}
                      </button>
                    </Show>
                  </div>

                  <Show when={errorText()}>
                    <div role="alert" class="openbio-huddle-error openbio-huddle-error-inline">
                      {errorText()}
                    </div>
                  </Show>
                </section>

                <aside class="openbio-huddle-sidebar" aria-label={language.t("openbio.huddle.sidebarLabel")}>
                  <div class="openbio-huddle-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      data-testid="openbio-huddle-tab-transcript"
                      class="openbio-huddle-tab"
                      classList={{ "openbio-huddle-tab-active": ui.activeTab === "transcript" }}
                      aria-selected={ui.activeTab === "transcript"}
                      onClick={() => setUi("activeTab", "transcript")}
                    >
                      {language.t("openbio.huddle.liveTranscript")}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      data-testid="openbio-huddle-tab-actions"
                      class="openbio-huddle-tab"
                      classList={{ "openbio-huddle-tab-active": ui.activeTab === "actions" }}
                      aria-selected={ui.activeTab === "actions"}
                      onClick={() => setUi("activeTab", "actions")}
                    >
                      {language.t("openbio.huddle.actionItemsTab", { count: huddle.state.actionItems.length })}
                    </button>
                  </div>

                  <Show
                    when={ui.activeTab === "transcript"}
                    fallback={
                      <div data-testid="openbio-huddle-actions" class="openbio-huddle-actions">
                        <Show
                          when={huddle.state.actionItems.length > 0}
                          fallback={
                            <div class="openbio-huddle-empty">
                              {language.t("openbio.huddle.noActionItems")}
                            </div>
                          }
                        >
                          <For each={huddle.state.actionItems}>
                            {(item) => {
                              const member = getVirtualTeamMember(item.agentId)
                              return (
                                <article
                                  data-testid="openbio-huddle-action-item"
                                  data-agent-id={item.agentId}
                                  data-priority={item.priority}
                                  class="openbio-huddle-action-item"
                                >
                                  <div class="openbio-huddle-action-head">
                                    {member ? <VirtualTeamAvatar member={member} size={28} /> : null}
                                    <div class="min-w-0 flex-1">
                                      <div class="openbio-huddle-action-identity">
                                        <span class="openbio-huddle-action-name">
                                          {member?.name ?? item.specialistName}
                                        </span>
                                        <span class="openbio-huddle-action-role">
                                          {member?.title ?? item.agentId}
                                        </span>
                                        <span
                                          class="openbio-action-priority"
                                          data-priority={item.priority}
                                        >
                                          {language.t(
                                            item.priority === "High"
                                              ? "openbio.meeting.priority.high"
                                              : item.priority === "Low"
                                                ? "openbio.meeting.priority.low"
                                                : "openbio.meeting.priority.medium",
                                          )}
                                        </span>
                                      </div>
                                      <div class="openbio-huddle-action-title">{item.title}</div>
                                      <div class="openbio-huddle-action-detail">{item.detail}</div>
                                    </div>
                                  </div>
                                  <div class="openbio-huddle-action-actions">
                                    <button
                                      type="button"
                                      data-testid="openbio-huddle-brief-btn"
                                      data-agent-id={item.agentId}
                                      class="openbio-action-btn openbio-action-btn-primary"
                                      onClick={() => briefItem(item)}
                                    >
                                      {language.t("openbio.meeting.brief", {
                                        name: member?.name ?? item.specialistName,
                                      })}
                                    </button>
                                    <button
                                      type="button"
                                      data-testid="openbio-huddle-send-agent-btn"
                                      data-agent-id={item.agentId}
                                      class="openbio-action-btn"
                                      onClick={() => sendItemToAgent(item)}
                                    >
                                      {language.t("openbio.handoff.sendToAgent")}
                                    </button>
                                  </div>
                                </article>
                              )
                            }}
                          </For>
                        </Show>
                      </div>
                    }
                  >
                    <div
                      data-testid="openbio-huddle-transcript"
                      class="openbio-huddle-transcript"
                    >
                      <Show
                        when={huddle.state.entries.length > 0}
                        fallback={
                          <div class="openbio-huddle-empty">
                            {language.t("openbio.huddle.emptyTranscript")}
                          </div>
                        }
                      >
                        <For each={huddle.state.entries}>
                          {(entry) => (
                            <HuddleTranscriptRow entry={entry} locale={language.intl()} />
                          )}
                        </For>
                      </Show>
                    </div>
                  </Show>
                </aside>
              </div>
            </Show>
          </section>
        </div>
      </Show>
    </Portal>
  )
}

function HuddleTranscriptRow(props: { entry: HuddleTranscriptEntry; locale: string }) {
  const language = useLanguage()
  const member = () =>
    props.entry.role === "specialist" && props.entry.agentId
      ? getVirtualTeamMember(props.entry.agentId)
      : undefined
  return (
    <article
      data-testid="openbio-huddle-transcript-entry"
      data-role={props.entry.role}
      data-agent-id={props.entry.agentId}
      data-status={props.entry.status}
      class="openbio-huddle-entry"
      classList={{ "openbio-huddle-entry-user": props.entry.role === "user" }}
    >
      <div class="openbio-huddle-entry-head">
        <Show
          when={member()}
          fallback={
            <span class="openbio-huddle-entry-user-avatar" aria-hidden="true">
              {language.t("openbio.huddle.youInitial")}
            </span>
          }
        >
          {(resolved) => <VirtualTeamAvatar member={resolved()} size={26} />}
        </Show>
        <div class="min-w-0 flex-1">
          <div class="openbio-huddle-entry-name">
            {props.entry.speakerName}
            <span class="openbio-huddle-entry-time">
              {formatTimestamp(props.entry.timestamp, props.locale)}
            </span>
          </div>
          <Show when={member()}>
            {(resolved) => <div class="openbio-huddle-entry-role">{resolved().title}</div>}
          </Show>
        </div>
        <Show when={props.entry.role === "specialist" && props.entry.agentId}>
          <VoiceListenButton
            keyId={`huddle-entry:${props.entry.id}`}
            agentId={props.entry.agentId!}
            text={props.entry.text}
            label={language.t("openbio.voice.listenTo", { name: props.entry.speakerName })}
          />
        </Show>
      </div>
      <div class="openbio-huddle-entry-text">{props.entry.text}</div>
    </article>
  )
}
