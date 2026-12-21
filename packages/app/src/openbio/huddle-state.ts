import { createStore } from "solid-js/store"
import {
  parseSpecialistActionItems,
  type SpecialistActionItem,
} from "./meeting-minutes"
import {
  getVirtualTeamMember,
  isDirectConsultSpecialist,
  VIRTUAL_TEAM_MEMBERS,
  type VirtualTeamId,
} from "./virtual-team"

export const HUDDLE_MIN_SPECIALISTS = 2
export const HUDDLE_MAX_SPECIALISTS = 4

export const HUDDLE_DEFAULT_SPECIALISTS: readonly VirtualTeamId[] = [
  "sophie-reg",
  "jenny-md",
  "bob-biostats",
  "marcus-cmc",
]

export const HUDDLE_PRESET_CORE_STRATEGY: readonly VirtualTeamId[] = HUDDLE_DEFAULT_SPECIALISTS
export const HUDDLE_PRESET_CLINICAL_STATS: readonly VirtualTeamId[] = ["jenny-md", "bob-biostats"]

export const HUDDLE_SPECIALIST_IDS: readonly VirtualTeamId[] = VIRTUAL_TEAM_MEMBERS.filter((member) =>
  isDirectConsultSpecialist(member.id),
).map((member) => member.id)

export type HuddleMode = "strategy" | "mock-fda-pre-ind" | "mock-fda-type-c" | "mock-ema-sa"

export const HUDDLE_MODES: readonly HuddleMode[] = [
  "strategy",
  "mock-fda-pre-ind",
  "mock-fda-type-c",
  "mock-ema-sa",
]

export const HUDDLE_DEFAULT_MODE: HuddleMode = "strategy"

export type HuddleRoundType = "kickoff" | "followup"

export const HUDDLE_ROUND_TYPES: readonly HuddleRoundType[] = ["kickoff", "followup"]

export const HUDDLE_DEFAULT_ROUND_TYPE: HuddleRoundType = "kickoff"

export const HUDDLE_MOCK_AGENCY_SPECIALISTS: readonly VirtualTeamId[] = [
  "sophie-reg",
  "jenny-md",
  "bob-biostats",
  "marcus-cmc",
]

export const HUDDLE_MODE_PRESETS: Record<HuddleMode, readonly VirtualTeamId[]> = {
  strategy: HUDDLE_DEFAULT_SPECIALISTS,
  "mock-fda-pre-ind": HUDDLE_MOCK_AGENCY_SPECIALISTS,
  "mock-fda-type-c": HUDDLE_MOCK_AGENCY_SPECIALISTS,
  "mock-ema-sa": HUDDLE_MOCK_AGENCY_SPECIALISTS,
}

export function isMockAgencyMode(mode: HuddleMode) {
  return mode === "mock-fda-pre-ind" || mode === "mock-fda-type-c" || mode === "mock-ema-sa"
}

export type HuddleStatus = "setup" | "active" | "running_turn" | "ended"
export type HuddleTileStatus = "idle" | "thinking" | "speaking" | "spoken"
export type HuddleEntryStatus = "complete" | "speaking" | "error" | "stopped"

export type HuddleTranscriptEntry = {
  id: string
  role: "user" | "specialist"
  agentId?: VirtualTeamId
  speakerName: string
  text: string
  timestamp: number
  status: HuddleEntryStatus
}

export type HuddleRosterError = "too-few" | "too-many" | "invalid"

export type HuddleRosterValidation =
  | { ok: true; ids: VirtualTeamId[] }
  | { ok: false; error: HuddleRosterError; ids: VirtualTeamId[] }

export function validateHuddleRoster(ids: readonly string[]): HuddleRosterValidation {
  const unique: VirtualTeamId[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    if (typeof raw !== "string") return { ok: false, error: "invalid", ids: unique }
    const id = raw.trim()
    if (!id) return { ok: false, error: "invalid", ids: unique }
    if (!isDirectConsultSpecialist(id)) return { ok: false, error: "invalid", ids: unique }
    const typed = id as VirtualTeamId
    if (seen.has(typed)) continue
    seen.add(typed)
    unique.push(typed)
  }
  if (unique.length < HUDDLE_MIN_SPECIALISTS) return { ok: false, error: "too-few", ids: unique }
  if (unique.length > HUDDLE_MAX_SPECIALISTS) return { ok: false, error: "too-many", ids: unique }
  return { ok: true, ids: unique }
}

export function actionItemDedupKey(item: SpecialistActionItem) {
  return `${item.agentId}\u0000${item.title.trim().toLowerCase()}\u0000${item.detail.trim().toLowerCase()}`
}

export function mergeSpecialistActionItems(
  existing: readonly SpecialistActionItem[],
  incoming: readonly SpecialistActionItem[],
): SpecialistActionItem[] {
  const seen = new Set(existing.map(actionItemDedupKey))
  const next = existing.map((item) => ({ ...item }))
  for (const item of incoming) {
    const key = actionItemDedupKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push({ ...item, id: `action-${next.length + 1}` })
  }
  return next
}

export function extractHuddleActionItems(text: string) {
  return parseSpecialistActionItems(text)
}

const PRIORITY_RANK: Record<SpecialistActionItem["priority"], number> = {
  High: 0,
  Medium: 1,
  Low: 2,
}

export function sortSpecialistActionItemsByPriority(
  items: readonly SpecialistActionItem[],
): SpecialistActionItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority] || a.index - b.index)
    .map(({ item }) => item)
}

export type HuddleState = {
  status: HuddleStatus
  mode: HuddleMode
  roundType: HuddleRoundType
  topic: string
  agenda: string
  roster: VirtualTeamId[]
  wrapUp: boolean
  audioEnabled: boolean
  activeAgentId: VirtualTeamId | null
  tileStates: Record<string, HuddleTileStatus>
  entries: HuddleTranscriptEntry[]
  actionItems: SpecialistActionItem[]
  discoveredFacts: string[]
  openQuestions: string[]
  readyForWrapUp: boolean
  beatCount: number
  wrapUpPlan: string
  editablePlanText: string
  wrappedUp: boolean
  activeSpecialistId: VirtualTeamId | null
  error: HuddleRosterError | string | null
}

export function createHuddleTileStates(roster: readonly VirtualTeamId[]) {
  return Object.fromEntries(
    ["director", ...roster].map((id) => [id, "idle" as HuddleTileStatus]),
  ) as Record<string, HuddleTileStatus>
}

export function mergeHuddleTextList(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const next = [...existing]
  const seen = new Set(existing.map((item) => item.trim().toLowerCase()))
  for (const raw of incoming) {
    const value = raw.replace(/\s+/g, " ").trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    next.push(value)
  }
  return next
}

export function createDefaultHuddleState(): HuddleState {
  return {
    status: "setup",
    mode: HUDDLE_DEFAULT_MODE,
    roundType: HUDDLE_DEFAULT_ROUND_TYPE,
    topic: "",
    agenda: "",
    roster: [...HUDDLE_DEFAULT_SPECIALISTS],
    wrapUp: true,
    audioEnabled: true,
    activeAgentId: null,
    tileStates: createHuddleTileStates(HUDDLE_DEFAULT_SPECIALISTS),
    entries: [],
    actionItems: [],
    discoveredFacts: [],
    openQuestions: [],
    readyForWrapUp: false,
    beatCount: 0,
    wrapUpPlan: "",
    editablePlanText: "",
    wrappedUp: false,
    activeSpecialistId: null,
    error: null,
  }
}

let huddleEntryCounter = 0

export function createHuddleEntry(input: {
  id?: string
  role: "user" | "specialist"
  agentId?: VirtualTeamId
  speakerName: string
  text: string
  timestamp?: number
  status?: HuddleEntryStatus
}): HuddleTranscriptEntry {
  return {
    id: input.id ?? `huddle-entry-${Date.now()}-${++huddleEntryCounter}`,
    role: input.role,
    agentId: input.agentId,
    speakerName: input.speakerName,
    text: input.text,
    timestamp: input.timestamp ?? Date.now(),
    status: input.status ?? "complete",
  }
}

export function createHuddleState() {
  const [state, setState] = createStore<HuddleState>(createDefaultHuddleState())

  const setRoster = (ids: readonly string[]) => {
    const validation = validateHuddleRoster(ids)
    if (!validation.ok) {
      setState("error", validation.error)
      return false
    }
    setState("roster", [...validation.ids])
    setState("tileStates", createHuddleTileStates(validation.ids))
    setState("error", null)
    return true
  }

  const toggleSpecialist = (id: VirtualTeamId) => {
    if (!isDirectConsultSpecialist(id)) return
    const current = state.roster
    if (current.includes(id)) {
      if (current.length <= HUDDLE_MIN_SPECIALISTS) return
      setRoster(current.filter((item) => item !== id))
      return
    }
    if (current.length >= HUDDLE_MAX_SPECIALISTS) return
    setRoster([...current, id])
  }

  const setMode = (mode: HuddleMode) => {
    if (!HUDDLE_MODES.includes(mode)) return
    setState("mode", mode)
    const preset = HUDDLE_MODE_PRESETS[mode]
    setRoster(preset)
    if (isMockAgencyMode(mode)) setState("wrapUp", true)
  }

  const setRoundType = (roundType: HuddleRoundType) => {
    if (!HUDDLE_ROUND_TYPES.includes(roundType)) return
    setState("roundType", roundType)
  }

  const setTopic = (topic: string) => setState("topic", topic)
  const setAgenda = (agenda: string) => setState("agenda", agenda)
  const setWrapUp = (value: boolean) => {
    if (isMockAgencyMode(state.mode)) {
      setState("wrapUp", true)
      return
    }
    setState("wrapUp", Boolean(value))
  }
  const setAudioEnabled = (value: boolean) => setState("audioEnabled", Boolean(value))
  const setStatus = (status: HuddleStatus) => setState("status", status)

  const start = (topic?: string) => {
    if (topic !== undefined) setState("topic", topic)
    const validation = validateHuddleRoster(state.roster)
    if (!validation.ok) {
      setState("error", validation.error)
      return false
    }
    if (isMockAgencyMode(state.mode)) setState("wrapUp", true)
    setState("roster", [...validation.ids])
    setState("tileStates", createHuddleTileStates(validation.ids))
    setState("entries", [])
    setState("actionItems", [])
    setState("discoveredFacts", [])
    setState("openQuestions", [])
    setState("readyForWrapUp", false)
    setState("beatCount", 0)
    setState("wrapUpPlan", "")
    setState("editablePlanText", "")
    setState("wrappedUp", false)
    setState("activeSpecialistId", null)
    setState("activeAgentId", null)
    setState("error", null)
    setState("status", "active")
    return true
  }

  const end = () => {
    setState("status", "ended")
    setState("activeAgentId", null)
  }

  const reset = () => {
    setState(createDefaultHuddleState())
  }

  const setActiveAgent = (id: VirtualTeamId | null) => setState("activeAgentId", id)

  const setTileState = (id: VirtualTeamId, status: HuddleTileStatus) => {
    setState("tileStates", id, status)
  }

  const addEntry = (entry: HuddleTranscriptEntry) => {
    setState("entries", (entries) => [...entries, entry])
  }

  const setActionItems = (items: readonly SpecialistActionItem[]) => {
    setState("actionItems", [...items])
  }

  const addDiscoveredFacts = (facts: readonly string[]) => {
    setState("discoveredFacts", (existing) => mergeHuddleTextList(existing, facts))
  }

  const addOpenQuestions = (questions: readonly string[]) => {
    setState("openQuestions", (existing) => mergeHuddleTextList(existing, questions))
  }

  const setReadyForWrapUp = (value: boolean) => setState("readyForWrapUp", Boolean(value))
  const setBeatCount = (value: number) => setState("beatCount", Math.max(0, value))
  const setWrapUpPlan = (plan: string) => setState("wrapUpPlan", plan)
  const setEditablePlanText = (plan: string) => setState("editablePlanText", plan)
  const setWrappedUp = (value: boolean) => setState("wrappedUp", Boolean(value))
  const setActiveSpecialist = (id: VirtualTeamId | null) => setState("activeSpecialistId", id)

  const setError = (error: string | null) => setState("error", error)

  return {
    state,
    setRoster,
    toggleSpecialist,
    setMode,
    setRoundType,
    setTopic,
    setAgenda,
    setWrapUp,
    setAudioEnabled,
    setStatus,
    start,
    end,
    reset,
    setActiveAgent,
    setTileState,
    addEntry,
    setActionItems,
    addDiscoveredFacts,
    addOpenQuestions,
    setReadyForWrapUp,
    setBeatCount,
    setWrapUpPlan,
    setEditablePlanText,
    setWrappedUp,
    setActiveSpecialist,
    setError,
  }
}

export type HuddleController = ReturnType<typeof createHuddleState>

const [huddlePanel, setHuddlePanel] = createStore<{ open: boolean }>({ open: false })

export function openTeamHuddle() {
  setHuddlePanel("open", true)
}

export function closeTeamHuddle() {
  setHuddlePanel("open", false)
}

export function useTeamHuddlePanel() {
  return {
    open: () => huddlePanel.open,
    openHuddle: openTeamHuddle,
    closeHuddle: closeTeamHuddle,
  }
}

export function huddleMemberName(id: VirtualTeamId) {
  return getVirtualTeamMember(id)?.name ?? id
}
