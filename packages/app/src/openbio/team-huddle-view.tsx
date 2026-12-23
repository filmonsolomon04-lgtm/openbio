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
import {
  createHuddleEntry,
  createHuddleState,
  HUDDLE_SPECIALIST_IDS,
  isMockAgencyMode,
  mergeSpecialistActionItems,
  sortSpecialistActionItemsByPriority,
  useTeamHuddlePanel,
  validateHuddleRoster,
  type HuddleMode,
  type HuddleTileStatus,
  type HuddleTranscriptEntry,
} from "./huddle-state"
import { createHandsFreeVoiceController, type HandsFreeNotice, type VadState } from "./huddle-vad"
import { createWrapUpPlanAutoTrigger, stripHuddleControlDirectives } from "./huddle-directives"
import { stripOpenDocDirectives } from "./doc-client"
import {
  formatHuddleActionItemText,
  formatHuddleMinutesMarkdown,
  huddleActionItemOwnerLabel,
  runChairOpening,
  runDiscoveryBeat,
  runWrapUpPlan,
} from "./huddle-orchestrator"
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
import {
  activeAgentId,
  activeAudioLevel,
  ensureVoiceStatus,
  speakMessage,
  speakStreamingMessage,
  stopSpeaking,
  voiceState,
  type StreamingSpeechHandle,
} from "./voice-state"
import { buildVoiceTranscriptionPrompt, splitCompletedSpeechSentences } from "./voice-client"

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

function modeBadgeKey(mode: HuddleMode) {
  if (mode === "mock-fda-pre-ind") return "openbio.huddle.modeBadge.fdaPreInd" as const
  if (mode === "mock-fda-type-c") return "openbio.huddle.modeBadge.fdaTypeC" as const
  if (mode === "mock-ema-sa") return "openbio.huddle.modeBadge.emaSa" as const
  return "openbio.huddle.modeBadge.strategy" as const
}

function handsFreeStatusKey(state: VadState) {
  if (state === "hearing") return "openbio.huddle.handsFree.hearing" as const
  if (state === "transcribing") return "openbio.huddle.handsFree.transcribing" as const
  if (state === "paused_for_ai") return "openbio.huddle.handsFree.pausedForAi" as const
  return "openbio.huddle.handsFree.listening" as const
}

function handsFreeNoticeKey(notice: HandsFreeNotice) {
  if (notice === "mic-denied") return "openbio.huddle.handsFree.notice.micDenied" as const
  if (notice === "mic-unsupported") return "openbio.huddle.handsFree.notice.micUnsupported" as const
  if (notice === "transcribe-failed") return "openbio.huddle.handsFree.notice.transcribeFailed" as const
  return "openbio.huddle.handsFree.notice.micError" as const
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
    opening: boolean
  }>({
    inputText: "",
    activeTab: "transcript",
    running: false,
    opening: false,
  })
  const meetingVoicePrompt = () =>
    buildVoiceTranscriptionPrompt({
      topic: huddle.state.topic,
      agenda: huddle.state.agenda,
      teamMembers: ["director", ...huddle.state.roster].map(
        (id) => getVirtualTeamMember(id)?.name ?? id,
      ),
    })
  const handsFree = createHandsFreeVoiceController({
    onAutoSendTranscript: (text) => handleHandsFreeTranscript(text),
    prompt: meetingVoicePrompt,
  })

  let inputRef: HTMLTextAreaElement | undefined
  let roundAbort: AbortController | null = null
  let roundGeneration = 0
  let wasOpen = false
  const pendingSpeechStreams = new Map<string, StreamingSpeechHandle>()
  const wrapUpPlanAutoTrigger = createWrapUpPlanAutoTrigger()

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
  const isMock = createMemo(() => isMockAgencyMode(huddle.state.mode))
  const aiBusy = createMemo(
    () => ui.running || activeVoiceAgent() !== null || voiceState.playbackPhase !== "idle",
  )

  const stopRound = () => {
    roundGeneration += 1
    const abort = roundAbort
    roundAbort = null
    abort?.abort()
    for (const handle of pendingSpeechStreams.values()) handle.cancel()
    pendingSpeechStreams.clear()
    stopSpeaking()
    huddle.setActiveAgent(null)
    settleTileStates()
    if (huddle.state.status === "running_turn" && panel.open()) huddle.setStatus("active")
    setUi({ running: false, opening: false })
  }

  const interruptAndSpeak = () => {
    stopRound()
    if (handsFree.active()) handsFree.resumeListening()
  }

  const leaveHuddle = () => {
    stopRound()
    stopSpeaking()
    handsFree.stop()
    huddle.end()
    panel.closeHuddle()
  }

  createEffect(() => {
    const open = panel.open()
    if (open && !wasOpen) {
      huddle.reset()
      wrapUpPlanAutoTrigger.reset()
      setUi({ inputText: "", activeTab: "transcript", running: false, opening: false })
      void ensureVoiceStatus()
    }
    if (!open && wasOpen) {
      stopRound()
      stopSpeaking()
      handsFree.stop()
    }
    wasOpen = open
  })

  createEffect(() => {
    if (!handsFree.active()) return
    const busy = ui.running || activeVoiceAgent() !== null || voiceState.playbackPhase !== "idle"
    const state = handsFree.state()
    if (busy) {
      if (state !== "paused_for_ai") handsFree.pauseForAi()
      return
    }
    if (state === "paused_for_ai") handsFree.resumeListening()
  })

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!panel.open()) return
      if (event.key === "Escape") {
        event.preventDefault()
        leaveHuddle()
        return
      }
      if (event.code !== "Space" && event.key !== " ") return
      if (event.repeat || !aiBusy()) return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return
      event.preventDefault()
      interruptAndSpeak()
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  onCleanup(() => {
    stopRound()
    stopSpeaking()
    handsFree.stop()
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
      text: stripHuddleControlDirectives(latest.text),
      firstMaxChars: 140,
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

  const readAssistantReply = (sessionID: string, messageID: string) => {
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
    const parts = sync().data.part[assistant.id] ?? []
    const text = parts
      .flatMap((part) =>
        part.type === "text" && !part.synthetic && !part.ignored && part.text.trim()
          ? [part.text.trim()]
          : [],
      )
      .join("\n\n")
      .trim()
    if (!text) return undefined
    return { text, completed: Boolean(info.time?.completed) }
  }

  const waitForAssistantReply = (
    sessionID: string,
    messageID: string,
    signal?: AbortSignal,
    onPartialText?: (text: string) => void,
  ) =>
    new Promise<string>((resolve, reject) => {
      let settled = false
      let lastPartial = ""
      let timer: ReturnType<typeof setInterval> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearInterval(timer)
        timer = undefined
        signal?.removeEventListener("abort", onAbort)
      }
      const check = () => {
        if (settled) return
        const result = readAssistantReply(sessionID, messageID)
        if (!result) return
        if ("error" in result) {
          settled = true
          cleanup()
          reject(new Error(result.error))
          return
        }
        if (result.text !== lastPartial) {
          lastPartial = result.text
          try {
            onPartialText?.(result.text)
          } catch (error) {
            settled = true
            cleanup()
            reject(error)
            return
          }
        }
        if (!result.completed) return
        settled = true
        cleanup()
        resolve(result.text)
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

  const huddleVariant = () => {
    try {
      const variants = local.model.variant?.list?.() ?? []
      if (variants.includes("low")) return "low"
      if (variants.includes("minimal")) return "minimal"
    } catch {
      // Fall back to the selected model variant when variants are unavailable.
    }
    return local.model.variant.current()
  }

  const executeTurn = async (input: {
    specialist: VirtualTeamMember
    prompt: string
    signal?: AbortSignal
    speechKey?: string
    streamSpeech?: boolean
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
      variant: huddleVariant(),
      text: input.prompt,
      legacyParts: [{ type: "text", text: input.prompt }],
    })
    if (input.signal?.aborted) throw createAbortError()

    const speechKey = input.speechKey
    if (!input.streamSpeech || !speechKey || !huddle.state.audioEnabled) {
      return await waitForAssistantReply(sessionID, messageID, input.signal)
    }

    const streamRef: { current: StreamingSpeechHandle | null } = { current: null }
    let emittedSentences = 0
    let finalized = false
    const ensureStream = () => {
      if (!streamRef.current) {
        streamRef.current = speakStreamingMessage({
          key: `huddle-stream:${speechKey}`,
          agentId: input.specialist.id,
          firstMaxChars: 140,
        })
      }
      return streamRef.current
    }
    const feed = (raw: string, final = false) => {
      if (finalized) return
      const visible = stripHuddleControlDirectives(stripOpenDocDirectives(raw ?? ""))
      const { sentences, remainder } = splitCompletedSpeechSentences(visible)
      for (let index = emittedSentences; index < sentences.length; index++) {
        ensureStream().pushText(sentences[index]!)
      }
      emittedSentences = sentences.length
      if (!final) return
      finalized = true
      const tail = remainder.trim()
      if (tail) ensureStream().pushText(tail)
      if (streamRef.current) {
        streamRef.current.finish()
        pendingSpeechStreams.set(speechKey, streamRef.current)
      }
    }

    try {
      const reply = await waitForAssistantReply(sessionID, messageID, input.signal, (partial) => {
        feed(partial, false)
      })
      feed(reply, true)
      return reply
    } catch (error) {
      finalized = true
      streamRef.current?.cancel()
      throw error
    }
  }

  const tileIds = () => ["director" as VirtualTeamId, ...huddle.state.roster]

  const settleTileStates = () => {
    for (const id of tileIds()) {
      const status = huddle.state.tileStates[id]
      if (status === "thinking" || status === "speaking") {
        huddle.setTileState(id, latestStatementFor(id) ? "spoken" : "idle")
      }
    }
  }

  const applyActionItems = (items: readonly SpecialistActionItem[]) => {
    const merged = mergeSpecialistActionItems(huddle.state.actionItems, items)
    huddle.setActionItems(
      isMockAgencyMode(huddle.state.mode) ? sortSpecialistActionItemsByPriority(merged) : merged,
    )
  }

  const speakTurn = async ({
    specialist,
    entry,
    text,
    speechKey,
  }: {
    specialist: VirtualTeamMember
    entry: HuddleTranscriptEntry
    text: string
    speechKey?: string
  }) => {
    const pending = speechKey ? pendingSpeechStreams.get(speechKey) : undefined
    if (speechKey) pendingSpeechStreams.delete(speechKey)
    if (pending) {
      await pending.done
      return
    }
    await speakMessage({ key: entry.id, agentId: specialist.id, text, firstMaxChars: 140 })
  }

  const handleEntry = (entry: HuddleTranscriptEntry) => {
    const clean = entry.role === "specialist"
      ? { ...entry, text: stripHuddleControlDirectives(entry.text) }
      : entry
    huddle.addEntry(clean)
    if (clean.role === "specialist" && clean.agentId && clean.agentId !== "director") {
      huddle.setActiveSpecialist(clean.agentId)
    }
  }

  const startHuddle = async () => {
    if (!huddle.start()) return
    setUi({ activeTab: "transcript", inputText: "", running: true, opening: true })
    void ensureVoiceStatus()
    huddle.setStatus("running_turn")
    huddle.setActiveAgent("director")
    huddle.setTileState("director", "thinking")
    const generation = ++roundGeneration
    const abort = new AbortController()
    roundAbort = abort
    const isActiveRound = () =>
      roundGeneration === generation && roundAbort === abort && !abort.signal.aborted
    const result = await runChairOpening({
      mode: huddle.state.mode,
      roundType: huddle.state.roundType,
      topic: huddle.state.topic,
      agenda: huddle.state.agenda,
      roster: huddle.state.roster,
      priorTurns: [],
      audioEnabled: huddle.state.audioEnabled,
      executeTurn: (turn) => executeTurn(turn),
      speakTurn,
      onEntry: (entry) => {
        if (isActiveRound()) handleEntry(entry)
      },
      onDirective: (directive) => {
        if (!isActiveRound()) return
        if (directive.facts.length > 0) huddle.addDiscoveredFacts(directive.facts)
        if (directive.decisions.length > 0) huddle.addDiscoveredFacts(directive.decisions)
        if (directive.openQuestions.length > 0) huddle.addOpenQuestions(directive.openQuestions)
        if (directive.readyForWrapup) huddle.setReadyForWrapUp(true)
      },
      onActionItems: (items) => {
        if (isActiveRound()) applyActionItems(items)
      },
      onTurnState: (agentId, status) => {
        if (isActiveRound()) huddle.setTileState(agentId, status)
      },
      onActiveAgent: (agentId) => {
        if (isActiveRound()) huddle.setActiveAgent(agentId)
      },
      onError: (message) => {
        if (isActiveRound()) huddle.setError(message)
      },
      signal: abort.signal,
    })
    if (!isActiveRound()) return
    if (roundAbort === abort) roundAbort = null
    huddle.setActiveAgent(null)
    huddle.setError(result.error ?? null)
    settleTileStates()
    if (panel.open()) huddle.setStatus("active")
    setUi({ running: false, opening: false })
    inputRef?.focus()
    const triggerAutoWrapUp =
      result.wrapUpPlanRequested &&
      !result.cancelled &&
      wrapUpPlanAutoTrigger.claim(result.entries[0]?.id ?? `opening:${huddle.state.topic}`)
    if (triggerAutoWrapUp && panel.open()) {
      queueMicrotask(() => {
        if (panel.open()) void wrapUpAndBuildPlan()
      })
    }
  }

  const submitQuestion = async (rawMessage: string) => {
    if (ui.running) return false
    const message = rawMessage.trim()
    if (!message) return false
    if (huddle.state.status === "setup" && !huddle.start()) return false
    if (huddle.state.status !== "active") return false
    const priorTurns = huddle.state.entries.map((entry) => ({ ...entry }))
    const userEntry = createHuddleEntry({
      role: "user",
      speakerName: language.t("openbio.huddle.you"),
      text: message,
      status: "complete",
    })
    huddle.addEntry(userEntry)
    setUi({ inputText: "", activeTab: "transcript", running: true, opening: false })
    huddle.setError(null)
    huddle.setStatus("running_turn")
    for (const id of tileIds()) huddle.setTileState(id, "idle")

    const generation = ++roundGeneration
    const abort = new AbortController()
    roundAbort = abort
    const isActiveRound = () =>
      roundGeneration === generation && roundAbort === abort && !abort.signal.aborted
    const result = await runDiscoveryBeat({
      mode: huddle.state.mode,
      roundType: huddle.state.roundType,
      topic: huddle.state.topic,
      agenda: huddle.state.agenda,
      roster: huddle.state.roster,
      userMessage: message,
      activeSpecialistId: huddle.state.activeSpecialistId,
      priorTurns,
      discoveredFacts: [...huddle.state.discoveredFacts],
      openQuestions: [...huddle.state.openQuestions],
      beatCount: huddle.state.beatCount,
      audioEnabled: huddle.state.audioEnabled,
      executeTurn: (turn) => executeTurn(turn),
      speakTurn,
      onEntry: (entry) => {
        if (isActiveRound()) handleEntry(entry)
      },
      onDirective: (directive) => {
        if (!isActiveRound()) return
        if (directive.facts.length > 0) huddle.addDiscoveredFacts(directive.facts)
        if (directive.decisions.length > 0) huddle.addDiscoveredFacts(directive.decisions)
        if (directive.openQuestions.length > 0) huddle.addOpenQuestions(directive.openQuestions)
      },
      onFacts: (facts) => {
        if (isActiveRound()) huddle.addDiscoveredFacts(facts)
      },
      onOpenQuestions: (questions) => {
        if (isActiveRound()) huddle.addOpenQuestions(questions)
      },
      onReadyForWrapUp: (ready) => {
        if (isActiveRound()) huddle.setReadyForWrapUp(ready)
      },
      onActionItems: (items) => {
        if (isActiveRound()) applyActionItems(items)
      },
      onTurnState: (agentId, status) => {
        if (isActiveRound()) huddle.setTileState(agentId, status)
      },
      onActiveAgent: (agentId) => {
        if (isActiveRound()) huddle.setActiveAgent(agentId)
      },
      onError: (message) => {
        if (isActiveRound()) huddle.setError(message)
      },
      signal: abort.signal,
    })
    if (!isActiveRound()) return false
    if (roundAbort === abort) roundAbort = null
    huddle.setActiveAgent(null)
    huddle.setError(result.error ?? null)
    huddle.setReadyForWrapUp(result.readyForWrapup)
    huddle.setBeatCount(huddle.state.beatCount + 1)
    settleTileStates()
    if (panel.open()) huddle.setStatus("active")
    setUi("running", false)
    const triggerAutoWrapUp =
      result.wrapUpPlanRequested &&
      !result.cancelled &&
      wrapUpPlanAutoTrigger.claim(userEntry.id)
    if (triggerAutoWrapUp && panel.open()) {
      queueMicrotask(() => {
        if (panel.open()) void wrapUpAndBuildPlan()
      })
    }
    return true
  }

  const wrapUpAndBuildPlan = async () => {
    if (ui.running) return
    if (huddle.state.status === "setup" || huddle.state.entries.length === 0) return
    const priorTurns = huddle.state.entries.map((entry) => ({ ...entry }))
    setUi({ running: true, activeTab: "actions" })
    huddle.setError(null)
    huddle.setStatus("running_turn")
    for (const id of tileIds()) huddle.setTileState(id, "idle")
    const generation = ++roundGeneration
    const abort = new AbortController()
    roundAbort = abort
    const isActiveRound = () =>
      roundGeneration === generation && roundAbort === abort && !abort.signal.aborted
    const result = await runWrapUpPlan({
      mode: huddle.state.mode,
      roundType: huddle.state.roundType,
      topic: huddle.state.topic,
      agenda: huddle.state.agenda,
      roster: huddle.state.roster,
      priorTurns,
      discoveredFacts: [...huddle.state.discoveredFacts],
      openQuestions: [...huddle.state.openQuestions],
      actionItems: [...huddle.state.actionItems],
      audioEnabled: huddle.state.audioEnabled,
      executeTurn: (turn) => executeTurn(turn),
      speakTurn,
      onEntry: (entry) => {
        if (isActiveRound()) handleEntry(entry)
      },
      onActionItems: (items) => {
        if (isActiveRound()) applyActionItems(items)
      },
      onTurnState: (agentId, status) => {
        if (isActiveRound()) huddle.setTileState(agentId, status)
      },
      onActiveAgent: (agentId) => {
        if (isActiveRound()) huddle.setActiveAgent(agentId)
      },
      onError: (message) => {
        if (isActiveRound()) huddle.setError(message)
      },
      signal: abort.signal,
    })
    if (!isActiveRound()) return
    if (roundAbort === abort) roundAbort = null
    huddle.setActiveAgent(null)
    huddle.setError(result.error ?? null)
    if (!result.cancelled && result.wrapUpPlan.trim()) {
      huddle.setWrapUpPlan(result.wrapUpPlan)
      huddle.setEditablePlanText(result.wrapUpPlan)
      huddle.setWrappedUp(true)
      huddle.setReadyForWrapUp(false)
    }
    settleTileStates()
    if (panel.open()) huddle.setStatus("active")
    setUi("running", false)
  }

  const askTeam = async () => {
    await submitQuestion(ui.inputText)
  }

  async function handleHandsFreeTranscript(text: string) {
    const trimmed = text.trim()
    if (!trimmed) return
    handsFree.pauseForAi()
    const started = await submitQuestion(trimmed)
    if (!started && handsFree.active() && handsFree.state() === "paused_for_ai") {
      handsFree.resumeListening()
    }
  }

  const toggleHandsFree = async () => {
    if (handsFree.active()) {
      handsFree.stop()
      return
    }
    await handsFree.start()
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

  const handoffToAgent = (prompt: string) => {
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

  const sendItemToAgent = (item: SpecialistActionItem) => {
    handoffToAgent(formatPlanToAgentPrompt(formatActionItemAgentPrompt(item), labels()))
  }

  const sendPlanToAgent = () => {
    const plan = huddle.state.editablePlanText.trim()
    if (!plan) return
    handoffToAgent(formatPlanToAgentPrompt(plan, labels()))
  }

  const exportMinutes = () => {
    if (huddle.state.entries.length === 0) return
    const participants: VirtualTeamId[] = [...huddle.state.roster]
    if (!participants.includes("director")) participants.unshift("director")
    const markdown = formatHuddleMinutesMarkdown({
      mode: huddle.state.mode,
      roundType: huddle.state.roundType,
      topic: topicLabel(),
      agenda: huddle.state.agenda,
      participants,
      entries: huddle.state.entries,
      actionItems: huddle.state.actionItems,
      discoveredFacts: huddle.state.discoveredFacts,
      openQuestions: huddle.state.openQuestions,
      wrapUpPlan: huddle.state.editablePlanText,
    })
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = `openbio-team-meeting-${huddle.state.mode}.md`
    anchor.rel = "noopener"
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  const canStart = () => validateHuddleRoster(huddle.state.roster).ok
  const tileMembers = createMemo<VirtualTeamId[]>(() => ["director", ...huddle.state.roster])
  const latestSpeakerEntry = createMemo(() =>
    huddle.state.entries
      .filter((entry) => entry.role === "specialist" && entry.text.trim().length > 0)
      .at(-1),
  )
  const busyAgent = createMemo<VirtualTeamId | null>(
    () => (activeVoiceAgent() as VirtualTeamId | null) ?? huddle.state.activeAgentId,
  )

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
                    <Show when={isMock()}>
                      <span class="openbio-huddle-dot" aria-hidden="true" />
                      <span
                        data-testid="openbio-huddle-mode-badge"
                        class="openbio-huddle-mode-badge"
                      >
                        {language.t(modeBadgeKey(huddle.state.mode))}
                      </span>
                    </Show>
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

                    <div class="openbio-huddle-setup-field">
                      <label for="openbio-meeting-agenda-input" class="openbio-huddle-field-label">
                        {language.t("openbio.huddle.agendaLabel")}
                      </label>
                      <textarea
                        id="openbio-meeting-agenda-input"
                        data-testid="openbio-meeting-agenda-input"
                        class="openbio-huddle-agenda-input"
                        rows={3}
                        value={huddle.state.agenda}
                        placeholder={language.t("openbio.huddle.agendaPlaceholder")}
                        onInput={(event) => huddle.setAgenda(event.currentTarget.value)}
                      />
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
                        onClick={() => void startHuddle()}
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
                  <div class="openbio-huddle-grid" data-count={tileMembers().length}>
                    <For each={tileMembers()}>
                      {(id) => {
                        const member = getVirtualTeamMember(id)!
                        const latest = () => latestStatementFor(id)
                        return (
                          <HuddleTile
                            member={member}
                            chair={id === "director"}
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

                  <div
                    data-testid="openbio-huddle-caption"
                    data-agent-id={busyAgent() ?? latestSpeakerEntry()?.agentId ?? "director"}
                    data-state={ui.opening ? "opening" : busyAgent() ? "active" : "latest"}
                    class="openbio-huddle-caption"
                  >
                    <Show
                      when={ui.opening && huddle.state.entries.length === 0}
                      fallback={
                        <Show
                          when={latestSpeakerEntry()}
                          fallback={
                            <Show
                              when={busyAgent()}
                              fallback={<span>{language.t("openbio.huddle.captionIdle")}</span>}
                            >
                              {(agentId) => (
                                <span>
                                  {language.t("openbio.huddle.captionThinking", {
                                    name: getVirtualTeamMember(agentId())?.name ?? agentId(),
                                  })}
                                </span>
                              )}
                            </Show>
                          }
                        >
                          {(entry) => (
                            <>
                              <span class="openbio-huddle-caption-speaker">
                                {entry().speakerName}
                              </span>
                              <span class="openbio-huddle-caption-text">{stripHuddleControlDirectives(entry().text)}</span>
                            </>
                          )}
                        </Show>
                      }
                    >
                      <span>{language.t("openbio.huddle.openingCaption")}</span>
                    </Show>
                  </div>

                  <div class="openbio-huddle-control-bar">
                    <button
                      type="button"
                      data-testid="openbio-huddle-handsfree-btn"
                      class="openbio-huddle-handsfree-btn"
                      classList={{ "openbio-huddle-handsfree-btn-on": handsFree.active() }}
                      aria-pressed={handsFree.active()}
                      title={language.t("openbio.huddle.handsFree.label")}
                      onClick={() => void toggleHandsFree()}
                    >
                      <span class="openbio-huddle-handsfree-dot" aria-hidden="true" />
                      {language.t("openbio.huddle.handsFree.label")}
                    </button>
                    <VoiceBriefButton
                      disabled={ui.running || handsFree.active()}
                      sttPrompt={meetingVoicePrompt}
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
                    <button
                      type="button"
                      data-testid="openbio-huddle-wrapup-btn"
                      data-ready={huddle.state.readyForWrapUp ? "true" : "false"}
                      class="openbio-huddle-wrapup-btn"
                      classList={{
                        "openbio-huddle-wrapup-btn-ready": huddle.state.readyForWrapUp,
                        "openbio-huddle-wrapup-btn-done": huddle.state.wrappedUp,
                      }}
                      disabled={ui.running || huddle.state.entries.length === 0}
                      onClick={() => void wrapUpAndBuildPlan()}
                    >
                      {language.t("openbio.huddle.wrapUpPlanButton")}
                    </button>
                  </div>

                  <Show when={handsFree.active() || handsFree.notice() !== null || aiBusy()}>
                    <div class="openbio-huddle-call-strip">
                      <Show when={handsFree.active()}>
                        <div
                          data-testid="openbio-huddle-handsfree-status"
                          data-state={handsFree.state()}
                          class="openbio-huddle-handsfree-status"
                          role="status"
                        >
                          <span class="openbio-huddle-handsfree-status-dot" aria-hidden="true" />
                          <span>{language.t(handsFreeStatusKey(handsFree.state()))}</span>
                          <span class="openbio-huddle-mic-meter" aria-hidden="true">
                            <span
                              class="openbio-huddle-mic-meter-fill"
                              style={{ width: `${Math.round(handsFree.micLevel() * 100)}%` }}
                            />
                          </span>
                        </div>
                      </Show>
                      <Show when={handsFree.notice()}>
                        {(notice) => (
                          <span
                            data-testid="openbio-huddle-handsfree-notice"
                            class="openbio-huddle-handsfree-notice"
                            role="alert"
                          >
                            <span>{language.t(handsFreeNoticeKey(notice()))}</span>
                            <button
                              type="button"
                              class="openbio-voice-error-dismiss"
                              aria-label={language.t("openbio.voice.error.dismiss")}
                              title={language.t("openbio.voice.error.dismiss")}
                              onClick={() => handsFree.dismissNotice()}
                            >
                              ×
                            </button>
                          </span>
                        )}
                      </Show>
                      <Show when={aiBusy()}>
                        <button
                          type="button"
                          data-testid="openbio-huddle-interrupt-btn"
                          class="openbio-huddle-interrupt-btn"
                          onClick={() => interruptAndSpeak()}
                        >
                          {language.t("openbio.huddle.handsFree.interrupt")}
                        </button>
                      </Show>
                    </div>
                  </Show>

                  <Show when={errorText()}>
                    <div role="alert" class="openbio-huddle-error openbio-huddle-error-inline">
                      {errorText()}
                    </div>
                  </Show>
                </section>

                <aside class="openbio-huddle-sidebar" aria-label={language.t("openbio.huddle.sidebarLabel")}>
                  <div class="openbio-huddle-sidebar-head">
                    <span class="openbio-huddle-sidebar-title">
                      {language.t("openbio.huddle.discoverySidebarTitle")}
                    </span>
                    <button
                      type="button"
                      data-testid="openbio-huddle-export-btn"
                      class="openbio-huddle-export-btn"
                      disabled={huddle.state.entries.length === 0}
                      title={language.t("openbio.huddle.exportMinutes")}
                      onClick={exportMinutes}
                    >
                      {language.t("openbio.huddle.exportMinutes")}
                    </button>
                  </div>
                  <div class="openbio-huddle-brief" data-testid="openbio-huddle-brief">
                    <div class="openbio-huddle-brief-block">
                      <div class="openbio-huddle-brief-label">
                        {language.t("openbio.huddle.factsLabel")}
                      </div>
                      <div
                        data-testid="openbio-huddle-facts"
                        class="openbio-huddle-brief-list"
                      >
                        <Show
                          when={huddle.state.discoveredFacts.length > 0}
                          fallback={
                            <span class="openbio-huddle-brief-empty">
                              {language.t("openbio.huddle.factsEmpty")}
                            </span>
                          }
                        >
                          <ul>
                            <For each={huddle.state.discoveredFacts}>
                              {(fact) => <li>{fact}</li>}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    </div>
                    <div class="openbio-huddle-brief-block">
                      <div class="openbio-huddle-brief-label">
                        {language.t("openbio.huddle.unknownsLabel")}
                      </div>
                      <div
                        data-testid="openbio-huddle-unknowns"
                        class="openbio-huddle-brief-list"
                      >
                        <Show
                          when={huddle.state.openQuestions.length > 0}
                          fallback={
                            <span class="openbio-huddle-brief-empty">
                              {language.t("openbio.huddle.unknownsEmpty")}
                            </span>
                          }
                        >
                          <ul>
                            <For each={huddle.state.openQuestions}>
                              {(question) => <li>{question}</li>}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    </div>
                    <Show
                      when={
                        huddle.state.wrappedUp ||
                        huddle.state.editablePlanText.trim() ||
                        huddle.state.wrapUpPlan.trim()
                      }
                    >
                      <div class="openbio-huddle-brief-block openbio-huddle-plan-block">
                        <label
                          for="openbio-meeting-plan-editor"
                          class="openbio-huddle-brief-label"
                        >
                          {language.t("openbio.huddle.writtenActionPlanLabel")}
                        </label>
                        <textarea
                          id="openbio-meeting-plan-editor"
                          data-testid="openbio-meeting-plan-editor"
                          class="openbio-huddle-plan-editor"
                          rows={12}
                          value={huddle.state.editablePlanText}
                          onInput={(event) =>
                            huddle.setEditablePlanText(event.currentTarget.value)
                          }
                        />
                        <button
                          type="button"
                          data-testid="openbio-huddle-send-plan-btn"
                          class="openbio-huddle-primary-btn openbio-huddle-send-plan-btn"
                          disabled={ui.running || !huddle.state.editablePlanText.trim()}
                          onClick={sendPlanToAgent}
                        >
                          {language.t("openbio.huddle.sendFullPlanToAgent")}
                        </button>
                      </div>
                    </Show>
                  </div>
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
                      {isMock()
                        ? language.t("openbio.huddle.gapListTab", { count: huddle.state.actionItems.length })
                        : language.t("openbio.huddle.actionItemsTab", { count: huddle.state.actionItems.length })}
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
                              {isMock()
                                ? language.t("openbio.huddle.noGapItems")
                                : language.t("openbio.huddle.noActionItems")}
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
                                          {huddleActionItemOwnerLabel(item)}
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
                                      <div class="openbio-huddle-action-title">
                                        {formatHuddleActionItemText(item)}
                                      </div>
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
            text={stripHuddleControlDirectives(props.entry.text)}
            label={language.t("openbio.voice.listenTo", { name: props.entry.speakerName })}
          />
        </Show>
      </div>
      <div class="openbio-huddle-entry-text">{stripHuddleControlDirectives(props.entry.text)}</div>
    </article>
  )
}
