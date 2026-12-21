import { parseSpecialistActionItems, type SpecialistActionItem } from "./meeting-minutes"
import {
  extractHuddleActionItems,
  isMockAgencyMode,
  mergeSpecialistActionItems,
  sortSpecialistActionItemsByPriority,
  validateHuddleRoster,
} from "./huddle-state"
import type { HuddleMode, HuddleTileStatus, HuddleTranscriptEntry } from "./huddle-state"
import {
  getVirtualTeamMember,
  getVirtualTeamMembers,
  VIRTUAL_TEAM_MEMBERS,
  type VirtualTeamId,
  type VirtualTeamMember,
} from "./virtual-team"

export const HUDDLE_ACTION_ITEM_FORMAT =
  "- **[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task or suggested prompt>"
export const HUDDLE_GAP_ITEM_FORMAT =
  "- **[<agentId> | <High|Medium|Low>]** <Gap Title> — <Remediation action>"

const VALID_AGENT_IDS = VIRTUAL_TEAM_MEMBERS.map((member) => member.id)

export type BuildHuddleTurnPromptInput = {
  topic: string
  userMessage: string
  specialist: VirtualTeamMember
  priorTurns?: readonly HuddleTranscriptEntry[]
  isWrapUp?: boolean
  mode?: HuddleMode
}

export function mockAgencyMeetingName(mode: HuddleMode) {
  if (mode === "mock-fda-pre-ind") return "Mock FDA Pre-IND Meeting Rehearsal"
  if (mode === "mock-fda-type-c") return "Mock FDA Type C Meeting Rehearsal"
  if (mode === "mock-ema-sa") return "Mock EMA Scientific Advice Rehearsal"
  return "Strategy Huddle"
}

export function mockAgencyMeetingFocus(mode: HuddleMode) {
  if (mode === "mock-fda-pre-ind") return "FDA Pre-IND alignment and briefing package questions"
  if (mode === "mock-fda-type-c") return "FDA Type C alignment, endpoint, and bridging questions"
  if (mode === "mock-ema-sa") return "EMA SAWP / CHMP scientific advice and EU alignment"
  return ""
}

export function mockAgencyDivisionLens(member: VirtualTeamMember) {
  const lenses: Partial<Record<VirtualTeamId, string>> = {
    "sophie-reg": "Regulatory pathway and agency questions",
    "jenny-md": "Clinical endpoints and safety",
    "bob-biostats": "Biostatistics power and estimands",
    "marcus-cmc": "CMC Module 3 and OPQ",
    "hannah-clinpharm": "Clinical pharmacology, PK/PD, and dosing",
    "anders-nonclinical": "Nonclinical toxicology and Module 4",
    "claire-writer": "Narrative clarity and cross-section consistency",
    "nadia-qa": "Data integrity and consistency audit",
    "victor-redteam": "Adversarial agency challenge and Q&A",
  }
  return lenses[member.id] ?? member.focus
}

function priorTurnLines(priorTurns: readonly HuddleTranscriptEntry[] | undefined) {
  if (!priorTurns || priorTurns.length === 0) return []
  const turns = priorTurns.filter((turn) => turn.text.trim().length > 0)
  if (turns.length === 0) return []
  const lines = ["Prior huddle turns (build on these without repeating them):"]
  for (const turn of turns) {
    const label =
      turn.role === "specialist" && turn.agentId
        ? `${turn.speakerName} (${turn.agentId})`
        : turn.speakerName || "User"
    lines.push(`- ${label}: ${turn.text.trim()}`)
  }
  return lines
}

export function buildHuddleTurnPrompt(input: BuildHuddleTurnPromptInput): string {
  const topic = input.topic.trim() || "Team Huddle"
  const userMessage = input.userMessage.trim()
  const wrapUp = input.isWrapUp === true || input.specialist.id === "director"
  const mode = input.mode ?? "strategy"
  const mockAgency = isMockAgencyMode(mode)
  const lines: string[] = []

  if (mockAgency && wrapUp) {
    lines.push(
      `You are ${input.specialist.name} (${input.specialist.id}) · ${input.specialist.title}, closing this ${mockAgencyMeetingName(mode)}.`,
    )
    lines.push(
      "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    )
    lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
    lines.push(`Meeting topic: ${topic}`)
    if (userMessage) lines.push(`Current question from the user: ${userMessage}`)
    lines.push(...priorTurnLines(input.priorTurns))
    lines.push(
      "Give a concise 3-sentence synthesis in plain spoken English, then present a Prioritized Agency Gap List ranked by severity from High to Medium to Low. No long tables and no preamble boilerplate.",
    )
    lines.push(
      "List every concrete agency deficiency gap as single-line bullets in this exact format:",
      HUDDLE_GAP_ITEM_FORMAT,
    )
    lines.push(
      "Sort the gap bullets with High severity first, then Medium, then Low (High → Medium → Low). Deduplicate repeated gaps and tag each gap with the owning specialist ID and remediation action.",
    )
  } else if (mockAgency) {
    const lens = mockAgencyDivisionLens(input.specialist)
    lines.push(
      `You are ${input.specialist.name} (${input.specialist.id}) · ${input.specialist.title}, serving on a ${mockAgencyMeetingName(mode)}.`,
    )
    lines.push(
      "Inspect relevant workspace drafts and documents in read-only Plan mode if they are present. Challenge the current briefing package from your specific agency division lens: " +
        lens +
        ".",
    )
    lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
    lines.push(
      "Deliver 1–2 sharp, concrete deficiency risks or agency questions in concise spoken English (3–5 sentences). Use no long tables and no preamble boilerplate. Build directly on prior panel members' points without repeating them.",
    )
    lines.push(
      "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    )
    lines.push(`Meeting topic: ${topic}`)
    if (userMessage) lines.push(`Current question from the user: ${userMessage}`)
    lines.push(...priorTurnLines(input.priorTurns))
    lines.push(
      "Finish with structured gap action items as single-line bullets in this exact format (Gap Title followed by the remediation action):",
      HUDDLE_GAP_ITEM_FORMAT,
    )
    lines.push("Use High, Medium, or Low severity to rank agency impact.")
  } else if (wrapUp) {
    lines.push(
      `You are ${input.specialist.name} (${input.specialist.id}) · ${input.specialist.title}, closing this live team huddle.`,
    )
    lines.push(
      "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    )
    lines.push(`Meeting topic: ${topic}`)
    if (userMessage) lines.push(`Current question from the user: ${userMessage}`)
    lines.push(...priorTurnLines(input.priorTurns))
    lines.push(
      "Give a concise 3-sentence synthesis in plain spoken English that captures the team's key conclusions and next step. No long tables and no preamble boilerplate.",
    )
    lines.push(
      "After the synthesis, append any concrete specialist-tagged action items as single-line bullets in this exact format:",
      HUDDLE_ACTION_ITEM_FORMAT,
    )
  } else {
    lines.push(`You are ${input.specialist.name} (${input.specialist.id}) · ${input.specialist.title}.`)
    lines.push(
      "Respond in character as if speaking live in a short team huddle: 3–5 concise spoken sentences in plain spoken English. Use no long tables and no preamble boilerplate. Build directly on prior speakers' points without repeating them.",
    )
    lines.push(
      "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    )
    lines.push(`Meeting topic: ${topic}`)
    if (userMessage) lines.push(`Current question from the user: ${userMessage}`)
    lines.push(...priorTurnLines(input.priorTurns))
    lines.push(
      "If relevant, finish with 1–2 concrete action items as single-line bullets in this exact format:",
      HUDDLE_ACTION_ITEM_FORMAT,
    )
  }

  lines.push(
    `Use only valid OpenBio Virtual Team specialist IDs: ${VALID_AGENT_IDS.join(", ")}.`,
    "Omit an action item rather than inventing an owner when no specialist is implied.",
  )
  return lines.join("\n")
}

export type HuddleTurnExecution = {
  specialist: VirtualTeamMember
  prompt: string
  isWrapUp: boolean
  index: number
  signal?: AbortSignal
}

export type HuddleSpeakTurnInput = {
  specialist: VirtualTeamMember
  entry: HuddleTranscriptEntry
  text: string
  isWrapUp: boolean
  signal?: AbortSignal
}

export type RunHuddleRoundInput = {
  topic: string
  userMessage: string
  roster: readonly VirtualTeamId[]
  mode?: HuddleMode
  priorTurns?: readonly HuddleTranscriptEntry[]
  includeWrapUp?: boolean
  audioEnabled?: boolean
  executeTurn: (turn: HuddleTurnExecution) => Promise<string>
  speakTurn?: (turn: HuddleSpeakTurnInput) => Promise<void>
  onEntry?: (entry: HuddleTranscriptEntry) => void
  onActionItems?: (items: readonly SpecialistActionItem[]) => void
  onTurnState?: (agentId: VirtualTeamId, status: HuddleTileStatus) => void
  onActiveAgent?: (agentId: VirtualTeamId | null) => void
  onError?: (message: string) => void
  signal?: AbortSignal
  now?: () => number
  createId?: () => string
}

export type RunHuddleRoundResult = {
  cancelled: boolean
  entries: HuddleTranscriptEntry[]
  actionItems: SpecialistActionItem[]
  error?: string
}

function isAbortLike(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return true
  if (!error || typeof error !== "object") return false
  const name = "name" in error ? (error as { name?: unknown }).name : undefined
  return name === "AbortError"
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export async function runHuddleRound(input: RunHuddleRoundInput): Promise<RunHuddleRoundResult> {
  const now = input.now ?? (() => Date.now())
  const createId = input.createId ?? (() => `huddle-entry-${now()}-${Math.random().toString(36).slice(2, 8)}`)
  const validation = validateHuddleRoster(input.roster)
  if (!validation.ok) {
    input.onError?.(validation.error)
    return { cancelled: false, entries: [], actionItems: [], error: validation.error }
  }

  const specialists = getVirtualTeamMembers(validation.ids)
  const turns: Array<{ member: VirtualTeamMember; isWrapUp: boolean }> = specialists.map((member) => ({
    member,
    isWrapUp: false,
  }))
  if (input.includeWrapUp) {
    const director = getVirtualTeamMember("director")
    if (director) turns.push({ member: director, isWrapUp: true })
  }

  const addedEntries: HuddleTranscriptEntry[] = []
  let actionItems: SpecialistActionItem[] = []
  let cancelled = false
  let failure: string | undefined

  const finish = (): RunHuddleRoundResult => {
    input.onActiveAgent?.(null)
    return { cancelled, entries: addedEntries, actionItems, error: failure }
  }

  try {
    for (let index = 0; index < turns.length; index++) {
      const turn = turns[index]!
      const { member, isWrapUp } = turn
      if (input.signal?.aborted) {
        cancelled = true
        break
      }

      input.onActiveAgent?.(member.id)
      input.onTurnState?.(member.id, "thinking")
      const prompt = buildHuddleTurnPrompt({
        topic: input.topic,
        userMessage: input.userMessage,
        specialist: member,
        priorTurns: [...(input.priorTurns ?? []), ...addedEntries],
        isWrapUp,
        mode: input.mode ?? "strategy",
      })

      let reply = ""
      try {
        reply = await input.executeTurn({
          specialist: member,
          prompt,
          isWrapUp,
          index,
          signal: input.signal,
        })
      } catch (error) {
        if (isAbortLike(error, input.signal)) {
          input.onTurnState?.(member.id, "idle")
          cancelled = true
          break
        }
        failure = errorMessage(error)
        input.onTurnState?.(member.id, "idle")
        input.onError?.(failure)
        break
      }

      if (input.signal?.aborted) {
        input.onTurnState?.(member.id, "idle")
        cancelled = true
        break
      }

      const text = (reply ?? "").trim()
      if (!text) {
        failure = `${member.name} returned an empty reply.`
        input.onTurnState?.(member.id, "idle")
        input.onError?.(failure)
        break
      }

      const entry: HuddleTranscriptEntry = {
        id: createId(),
        role: "specialist",
        agentId: member.id,
        speakerName: member.name,
        text,
        timestamp: now(),
        status: "complete",
      }
      addedEntries.push(entry)
      input.onEntry?.(entry)

      const parsed = extractHuddleActionItems(text)
      if (parsed.length > 0) {
        const merged = mergeSpecialistActionItems(actionItems, parsed)
        actionItems = isMockAgencyMode(input.mode ?? "strategy")
          ? sortSpecialistActionItemsByPriority(merged)
          : merged
        input.onActionItems?.(actionItems)
      }

      if (input.audioEnabled !== false && input.speakTurn) {
        input.onTurnState?.(member.id, "speaking")
        try {
          await input.speakTurn({ specialist: member, entry, text, isWrapUp, signal: input.signal })
        } catch (error) {
          if (isAbortLike(error, input.signal)) {
            input.onTurnState?.(member.id, "spoken")
            cancelled = true
            break
          }
          failure = errorMessage(error)
          input.onTurnState?.(member.id, "idle")
          input.onError?.(failure)
          break
        }
        if (input.signal?.aborted) {
          input.onTurnState?.(member.id, "spoken")
          cancelled = true
          break
        }
      }

      input.onTurnState?.(member.id, "spoken")
    }
  } finally {
    // Always clear the active agent even when a turn fails or is aborted.
  }

  return finish()
}

export function buildHuddleActionPrompt(item: SpecialistActionItem) {
  const member = getVirtualTeamMember(item.agentId)
  const owner = member ? `${member.name} (${item.agentId})` : item.agentId
  const detail = item.detail && item.detail !== item.title ? ` — ${item.detail}` : ""
  return `Huddle action item for ${owner} [${item.priority}]: ${item.title}${detail}`
}

export { parseSpecialistActionItems as parseHuddleSpecialistActionItems }
