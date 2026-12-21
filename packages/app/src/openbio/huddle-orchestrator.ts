import { parseSpecialistActionItems, type SpecialistActionItem } from "./meeting-minutes"
import {
  extractHuddleActionItems,
  isMockAgencyMode,
  mergeHuddleTextList,
  mergeSpecialistActionItems,
  sortSpecialistActionItemsByPriority,
  validateHuddleRoster,
} from "./huddle-state"
import type {
  HuddleMode,
  HuddleRoundType,
  HuddleTileStatus,
  HuddleTranscriptEntry,
} from "./huddle-state"
import {
  getVirtualTeamMember,
  getVirtualTeamMembers,
  isVirtualTeamId,
  VIRTUAL_TEAM_MEMBERS,
  type VirtualTeamId,
  type VirtualTeamMember,
} from "./virtual-team"

export const HUDDLE_ACTION_ITEM_FORMAT =
  "- **[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task or suggested prompt>"
export const HUDDLE_GAP_ITEM_FORMAT =
  "- **[<agentId> | <High|Medium|Low>]** <Gap Title> — <Remediation action>"
export const HUDDLE_PROMPT_MARKER = "[OpenBio Team Huddle]"
export const HUDDLE_PROMPT_MARKER_END = "[/OpenBio Team Huddle]"

export type HuddlePromptStage =
  | "chair-opening"
  | "chair-routing"
  | "discovery-specialist"
  | "wrap-up"

export type HuddleSpecialistInput = VirtualTeamId | VirtualTeamMember

const VALID_AGENT_IDS = VIRTUAL_TEAM_MEMBERS.map((member) => member.id)

export function huddleRoundLabel(roundType: HuddleRoundType) {
  return roundType === "followup" ? "Follow-up Review Call" : "Round 1 · Kickoff Discovery"
}

function resolveSpecialists(input: readonly HuddleSpecialistInput[] | undefined): VirtualTeamMember[] {
  if (!input) return []
  return input.flatMap((item) => {
    if (typeof item === "string") {
      const member = getVirtualTeamMember(item)
      return member ? [member] : []
    }
    return [item]
  })
}

function specialistNameList(specialists: readonly VirtualTeamMember[]) {
  return specialists.map((member) => `${member.name} (${member.id})`).join(", ")
}

export function huddleModeExportName(mode: HuddleMode) {
  if (mode === "mock-fda-pre-ind") return "Mock FDA Pre-IND"
  if (mode === "mock-fda-type-c") return "Mock FDA Type C"
  if (mode === "mock-ema-sa") return "Mock EMA Scientific Advice"
  return "Strategy Huddle"
}

function singleLine(value: string, fallback = "") {
  const cleaned = value.replace(/\s+/g, " ").trim()
  return cleaned || fallback
}

export function formatHuddlePromptEnvelope(
  input: {
    mode: HuddleMode
    topic: string
    specialist: VirtualTeamMember
    question: string
    isWrapUp: boolean
    roundType?: HuddleRoundType
    stage?: HuddlePromptStage
  },
  body: string,
) {
  if (body.trimStart().startsWith(HUDDLE_PROMPT_MARKER)) return body
  const topic = singleLine(input.topic, "Team Huddle")
  const question = singleLine(input.question, topic)
  const roundType = input.roundType ?? "kickoff"
  const stage =
    input.stage ??
    (input.isWrapUp
      ? "wrap-up"
      : input.specialist.id === "director"
        ? "chair-opening"
        : "discovery-specialist")
  return [
    HUDDLE_PROMPT_MARKER,
    `Mode: ${input.mode}`,
    `Round: ${roundType}`,
    `Stage: ${stage}`,
    `Topic: ${topic}`,
    `Speaker: ${singleLine(input.specialist.name, input.specialist.id)}`,
    `Agent: ${input.specialist.id}`,
    `WrapUp: ${input.isWrapUp ? "true" : "false"}`,
    `Question: ${question}`,
    HUDDLE_PROMPT_MARKER_END,
    "",
    body,
  ].join("\n")
}

export type ParsedHuddlePromptMessage = {
  mode: HuddleMode
  modeLabel: string
  roundType: HuddleRoundType
  stage: HuddlePromptStage
  topic: string
  speakerName: string
  agentId?: VirtualTeamId
  question: string
  isWrapUp: boolean
  body: string
}

function inferLegacyHuddleMode(text: string): HuddleMode | null {
  if (/Mock FDA Pre-IND/i.test(text)) return "mock-fda-pre-ind"
  if (/Mock FDA Type C/i.test(text)) return "mock-fda-type-c"
  if (/Mock EMA Scientific Advice/i.test(text)) return "mock-ema-sa"
  if (/short team huddle|live team huddle/i.test(text)) return "strategy"
  return null
}

function parseLegacyHuddlePromptMessage(rawText: string): ParsedHuddlePromptMessage | null {
  if (!rawText.trimStart().startsWith("You are ")) return null
  if (!/read-only Plan mode/i.test(rawText) || !/^Meeting topic:/m.test(rawText)) return null
  const mode = inferLegacyHuddleMode(rawText)
  if (!mode) return null
  const speakerMatch = rawText.match(/^You are (.+?) \(([a-z0-9-]+)\) · /m)
  const agentId = speakerMatch && isVirtualTeamId(speakerMatch[2]) ? speakerMatch[2] : undefined
  const member = agentId ? getVirtualTeamMember(agentId) : undefined
  const speakerName = singleLine(speakerMatch?.[1] ?? member?.name ?? "Specialist", "Specialist")
  const topic = singleLine(rawText.match(/^Meeting topic:\s*(.+)$/m)?.[1] ?? "", "Team Huddle")
  const question = singleLine(rawText.match(/^Current question from the user:\s*(.+)$/m)?.[1] ?? "", topic)
  const isWrapUp = /closing this/i.test(rawText) || agentId === "director"
  return {
    mode,
    modeLabel: huddleModeExportName(mode),
    roundType: "kickoff",
    stage: isWrapUp ? "wrap-up" : "discovery-specialist",
    topic,
    speakerName,
    agentId,
    question,
    isWrapUp,
    body: rawText,
  }
}

function parseHuddleStage(value: string | undefined): HuddlePromptStage | undefined {
  if (
    value === "chair-opening" ||
    value === "chair-routing" ||
    value === "discovery-specialist" ||
    value === "wrap-up"
  ) {
    return value
  }
  return undefined
}

export function parseHuddlePromptMessage(rawText: string): ParsedHuddlePromptMessage | null {
  if (!rawText) return null
  const match = rawText.match(
    /^\s*\[OpenBio Team Huddle\]\r?\n([\s\S]*?)\r?\n\[\/OpenBio Team Huddle\](?:\r?\n)*/,
  )
  if (!match) return parseLegacyHuddlePromptMessage(rawText)
  const header = match[1] ?? ""
  const field = (key: string) => header.match(new RegExp(`^${key}:\\s*(.*)$`, "mi"))?.[1]?.trim()
  const modeRaw = field("Mode")
  const mode: HuddleMode =
    modeRaw === "mock-fda-pre-ind" ||
    modeRaw === "mock-fda-type-c" ||
    modeRaw === "mock-ema-sa" ||
    modeRaw === "strategy"
      ? modeRaw
      : (inferLegacyHuddleMode(header) ?? "strategy")
  const roundRaw = field("Round")
  const roundType: HuddleRoundType = roundRaw === "followup" ? "followup" : "kickoff"
  const topic = singleLine(field("Topic") ?? "", "Team Huddle")
  const agentRaw = field("Agent")
  const agentId = agentRaw && isVirtualTeamId(agentRaw) ? agentRaw : undefined
  const speakerName = singleLine(
    field("Speaker") ?? (agentId ? getVirtualTeamMember(agentId)?.name : undefined) ?? "Specialist",
    "Specialist",
  )
  const question = singleLine(field("Question") ?? "", topic)
  const wrapUpFlag = /^true$/i.test(field("WrapUp") ?? "")
  const stageRaw = parseHuddleStage(field("Stage"))
  const stage: HuddlePromptStage =
    stageRaw ??
    (wrapUpFlag ? "wrap-up" : agentId === "director" ? "chair-opening" : "discovery-specialist")
  const isWrapUp = stageRaw
    ? stageRaw === "wrap-up"
    : wrapUpFlag || agentId === "director"
  return {
    mode,
    modeLabel: huddleModeExportName(mode),
    roundType,
    stage,
    topic,
    speakerName,
    agentId,
    question,
    isWrapUp,
    body: rawText.slice(match[0].length).trim(),
  }
}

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
  return formatHuddlePromptEnvelope(
    {
      mode,
      topic,
      specialist: input.specialist,
      question: userMessage || topic,
      isWrapUp: wrapUp,
    },
    lines.join("\n"),
  )
}

export type ChairDirective = {
  text: string
  nextSpeaker: VirtualTeamId | null
  facts: string[]
  openQuestions: string[]
  readyForWrapup: boolean
}

export type BuildChairOpeningPromptInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  specialists: readonly HuddleSpecialistInput[]
}

export function buildChairOpeningPrompt(input: BuildChairOpeningPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Huddle"
  const specialists = resolveSpecialists(input.specialists)
  const validSpeakers = specialists.map((member) => member.id)
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Strategy Huddle"
  const roundGoal =
    roundType === "followup"
      ? "Silently inspect existing workspace drafts and files in read-only Plan mode if they are present, and frame this Follow-up Review Call around reviewing the current draft, open gaps, and the user's comments or revisions for the next iteration. Do not re-ask basics already answered by the existing draft."
      : "Frame Round 1 · Kickoff Discovery around gathering what we need for a solid v1 First Draft: the core goal, asset and stage, existing data, key constraints, and critical assumptions."
  const director = getVirtualTeamMember("director")
  const speakerName = director?.name ?? "Elena"
  const lines: string[] = [
    `You are ${speakerName} (director) · ${director?.title ?? "Project Director"}, the Meeting Chair opening this ${meeting}.`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Call round: ${huddleRoundLabel(roundType)}.`,
    `Meeting topic: ${topic}`,
    `Specialists joining the call: ${specialistNameList(specialists) || "none"}.`,
    roundGoal,
    isMockAgencyMode(mode)
      ? `Agency focus: ${mockAgencyMeetingFocus(mode)}.`
      : "Keep the tone like a lightweight, senior advisory or CRO discovery call.",
    "Open the call out loud right now in 2–3 short spoken sentences with zero preamble boilerplate.",
    `Name the specialists joining the call, state this round's scoped goal, and then either ask 1 crisp opening discovery question directly to the user OR pass the mic to exactly 1 specialist to ask the first qualifying question.`,
    `When passing the mic, append one final control line exactly like: NEXT_SPEAKER: <single_id>. Use only one ID from [${validSpeakers.join(", ") || "none"}], or NEXT_SPEAKER: none when you ask the user directly.`,
    "Never call more than one specialist at a time, never give a lecture, and never dump a full plan during the call.",
    "Stop cleanly after your opening question or after passing the mic so the floor returns to the user.",
  ]
  return formatHuddlePromptEnvelope(
    {
      mode,
      topic,
      specialist: director ?? getVirtualTeamMember("director")!,
      question: topic,
      isWrapUp: false,
      roundType,
      stage: "chair-opening",
    },
    lines.join("\n"),
  )
}

export type BuildChairRoutingPromptInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  specialists: readonly HuddleSpecialistInput[]
  userMessage: string
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
  openQuestions?: readonly string[]
  beatCount?: number
}

export function buildChairRoutingPrompt(input: BuildChairRoutingPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Huddle"
  const specialists = resolveSpecialists(input.specialists)
  const validSpeakers = specialists.map((member) => member.id)
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Strategy Huddle"
  const userMessage = input.userMessage.trim()
  const facts = (input.discoveredFacts ?? []).filter((fact) => fact.trim())
  const openQuestions = (input.openQuestions ?? []).filter((question) => question.trim())
  const beatCount = input.beatCount ?? 0
  const director = getVirtualTeamMember("director") ?? getVirtualTeamMember("sophie-reg")!
  const lines: string[] = [
    `You are ${director.name} (director) · ${director.title}, the Meeting Chair routing this ${meeting} (${huddleRoundLabel(roundType)}).`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Meeting topic: ${topic}`,
  ]
  if (isMockAgencyMode(mode)) lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
  lines.push(`Active specialist roster: ${specialistNameList(specialists) || "none"}.`)
  if (userMessage) lines.push(`Latest answer from the user: ${userMessage}`)
  lines.push(...priorTurnLines(input.priorTurns))
  if (facts.length > 0) {
    lines.push("Already confirmed facts and decisions:")
    for (const fact of facts) lines.push(`- ${fact}`)
  }
  if (openQuestions.length > 0) {
    lines.push("Known open questions:")
    for (const question of openQuestions) lines.push(`- ${question}`)
  }
  lines.push(`Discovery beat count so far: ${beatCount}.`)
  lines.push(
    "React to the user's answer in 1 short spoken sentence (max ~25 words — never a lecture!), then choose what happens next.",
  )
  lines.push(
    "Extract newly confirmed truths or decisions as trailing control lines: `FACT: <concise confirmed fact/decision>` (one per line). Extract key remaining unknowns as `OPEN: <concise open question>` (one per line).",
  )
  lines.push(
    `Select strictly AT MOST ONE specialist to hold the floor next using a single trailing line: NEXT_SPEAKER: <single_id> or NEXT_SPEAKER: none. Prefer a specialist who has not yet had a chance to qualify their discipline, or whose domain is most impacted by what the user just said. Never list more than one ID. Valid IDs: [${validSpeakers.join(", ") || "none"}].`,
  )
  lines.push(
    "Once the key specialists have what they need for a scoped first draft — typically after 3–6 crisp beats, or sooner if the user signals they are ready — set `NEXT_SPEAKER: none` and `READY_FOR_WRAPUP: true`, and ask the user naturally: \"I think we have enough to put together a solid first draft for you to review — does this feel like a good stopping point for this round, or is there anything else you want us to factor in before we go draft it and schedule a follow-up review call?\"",
  )
  lines.push(
    "If not ready to wrap up and no specialist is needed next, use `NEXT_SPEAKER: none` and a brief natural follow-up so the user can keep going.",
  )
  lines.push(
    "Put all control lines (FACT, OPEN, NEXT_SPEAKER, READY_FOR_WRAPUP) on separate trailing lines after your spoken sentence — they are stripped before display and speech.",
  )
  return formatHuddlePromptEnvelope(
    {
      mode,
      topic,
      specialist: director,
      question: userMessage || topic,
      isWrapUp: false,
      roundType,
      stage: "chair-routing",
    },
    lines.join("\n"),
  )
}

function parseDirectiveValue(raw: string) {
  return raw.replace(/\*\*/g, "").replace(/^["'`]+|["'`]+$/g, "").trim()
}

export function parseChairDirective(
  rawText: string,
  allowedSpecialists: readonly HuddleSpecialistInput[] | readonly VirtualTeamId[] = [],
): ChairDirective {
  const allowedIds = new Set(resolveSpecialists(allowedSpecialists).map((member) => member.id))
  const visibleLines: string[] = []
  const facts: string[] = []
  const openQuestions: string[] = []
  const speakers: VirtualTeamId[] = []
  let readyForWrapup = false
  const directive =
    /^\s*(?:[-*•]\s*)?\**\s*(NEXT_SPEAKER|FACT|OPEN|READY_FOR_WRAPUP)\s*:\s*\**\s*(.*?)\s*$/i
  for (const line of (rawText ?? "").split(/\r?\n/)) {
    const match = line.match(directive)
    if (!match) {
      visibleLines.push(line)
      continue
    }
    const key = match[1]!.toUpperCase()
    const value = parseDirectiveValue(match[2] ?? "")
    if (key === "FACT") {
      if (value) facts.push(value)
      continue
    }
    if (key === "OPEN") {
      if (value) openQuestions.push(value)
      continue
    }
    if (key === "READY_FOR_WRAPUP") {
      if (/^(true|yes|1)$/i.test(value)) readyForWrapup = true
      continue
    }
    if (key === "NEXT_SPEAKER" && value && value.toLowerCase() !== "none") {
      for (const token of value.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean)) {
        if (allowedIds.has(token as VirtualTeamId) && !speakers.includes(token as VirtualTeamId)) {
          speakers.push(token as VirtualTeamId)
        }
      }
    }
  }
  const nextSpeaker = readyForWrapup ? null : (speakers[0] ?? null)
  return {
    text: visibleLines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    nextSpeaker,
    facts: mergeHuddleTextList([], facts),
    openQuestions: mergeHuddleTextList([], openQuestions),
    readyForWrapup,
  }
}

export type BuildDiscoverySpecialistPromptInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  specialist: VirtualTeamMember
  userMessage: string
  chairLeadIn?: string
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
}

export function buildDiscoverySpecialistPrompt(input: BuildDiscoverySpecialistPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Huddle"
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Strategy Huddle"
  const lens = mockAgencyDivisionLens(input.specialist)
  const userMessage = input.userMessage.trim()
  const facts = (input.discoveredFacts ?? []).filter((fact) => fact.trim())
  const lines: string[] = [
    `You are ${input.specialist.name} (${input.specialist.id}) · ${input.specialist.title}, a senior peer specialist on this ${meeting} (${huddleRoundLabel(roundType)}).`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Your discipline lens: ${lens}.`,
    `Meeting topic: ${topic}`,
  ]
  if (isMockAgencyMode(mode)) lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
  if (userMessage) lines.push(`Latest user message / focus: ${userMessage}`)
  if (input.chairLeadIn?.trim()) lines.push(`Elena's lead-in: ${input.chairLeadIn.trim()}`)
  lines.push(...priorTurnLines(input.priorTurns))
  if (facts.length > 0) {
    lines.push("Facts and decisions already uncovered:")
    for (const fact of facts) lines.push(`- ${fact}`)
  }
  lines.push(
    roundType === "followup"
      ? "Silently inspect existing drafts/files in the workspace in read-only Plan mode if present. Focus strictly on changes since the last draft, open gaps, and the user's comments or revisions — do not re-ask basic project questions already answered."
      : "Act like an experienced CRO, CDMO, or regulatory peer qualifying the project. Be curious and peer-level — not a passive subordinate and not lecturing.",
  )
  lines.push(
    "Speak in 1–2 crisp, natural spoken sentences (max ~45 words — super snappy). Your primary mission is to ask 1 razor-sharp, high-leverage qualifying question in your discipline so the upcoming first draft gets sharper (for example regulatory pathway or agency history, clinical endpoint or population, biostatistics power or design assumptions, CMC stage, formulation, or stability).",
  )
  lines.push(
    "Only give a brief 1-sentence expert answer if the user directly asked you a question or if you spot an immediate critical red flag. Do NOT dump a full plan, bullet list, or multi-sentence essay during the call. Then stop cleanly so the floor returns straight to the user.",
  )
  return formatHuddlePromptEnvelope(
    {
      mode,
      topic,
      specialist: input.specialist,
      question: userMessage || topic,
      isWrapUp: false,
      roundType,
      stage: "discovery-specialist",
    },
    lines.join("\n"),
  )
}

export type BuildWrapUpPlanPromptInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  specialists: readonly HuddleSpecialistInput[]
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
  openQuestions?: readonly string[]
}

export function buildWrapUpPlanPrompt(input: BuildWrapUpPlanPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Huddle"
  const specialists = resolveSpecialists(input.specialists)
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Strategy Huddle"
  const facts = (input.discoveredFacts ?? []).filter((fact) => fact.trim())
  const openQuestions = (input.openQuestions ?? []).filter((question) => question.trim())
  const director = getVirtualTeamMember("director") ?? getVirtualTeamMember("sophie-reg")!
  const lastUser = input.priorTurns
    ? [...input.priorTurns].reverse().find((turn) => turn.role === "user" && turn.text.trim())?.text.trim()
    : undefined
  const lines: string[] = [
    `You are ${director.name} (director) · ${director.title}, the Meeting Chair closing this ${meeting} (${huddleRoundLabel(roundType)}) and producing the wrap-up package.`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Meeting topic: ${topic}`,
    `Specialists on the call: ${specialistNameList(specialists) || "none"}.`,
  ]
  if (isMockAgencyMode(mode)) lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
  lines.push(...priorTurnLines(input.priorTurns))
  if (facts.length > 0) {
    lines.push("Facts and decisions uncovered during the call:")
    for (const fact of facts) lines.push(`- ${fact}`)
  }
  if (openQuestions.length > 0) {
    lines.push("Open unknowns still to resolve:")
    for (const question of openQuestions) lines.push(`- ${question}`)
  }
  lines.push(
    "Synthesize everything uncovered into an iterative, actionable First-Draft / Next-Iteration Package with these four clearly labeled Markdown sections:",
    "1. **Confirmed Project Brief & Decisions** — the confirmed truths and decisions from the call.",
    "2. **Scoped Draft Plan (for Agent Mode)** — concrete, focused steps to build the next draft cleanly in hours rather than trying to boil the ocean. Keep it scoped for this iteration.",
    "3. **Specialist Action Items** — single-line bullets in this exact format:",
    HUDDLE_ACTION_ITEM_FORMAT,
    "4. **Follow-Up Review Call Agenda** — 2–3 specific checkpoints to review together once the draft is created.",
    "Begin with a crisp 2-sentence spoken closing summary from Elena in plain spoken English, then present the four sections. No long tables and no preamble boilerplate.",
  )
  lines.push(
    `Use only valid OpenBio Virtual Team specialist IDs: ${VALID_AGENT_IDS.join(", ")}. Omit an action item rather than inventing an owner when no specialist is implied.`,
  )
  return formatHuddlePromptEnvelope(
    {
      mode,
      topic,
      specialist: director,
      question: lastUser || topic,
      isWrapUp: true,
      roundType,
      stage: "wrap-up",
    },
    lines.join("\n"),
  )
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

type SpeakerRunnerContext = {
  now: () => number
  createId: () => string
  audioEnabled?: boolean
  executeTurn: (turn: HuddleTurnExecution) => Promise<string>
  speakTurn?: (turn: HuddleSpeakTurnInput) => Promise<void>
  onEntry?: (entry: HuddleTranscriptEntry) => void
  onTurnState?: (agentId: VirtualTeamId, status: HuddleTileStatus) => void
  onActiveAgent?: (agentId: VirtualTeamId | null) => void
  onError?: (message: string) => void
  signal?: AbortSignal
}

type SpeakerTurnResult =
  | { kind: "ok"; text: string; entry: HuddleTranscriptEntry }
  | { kind: "cancelled" }
  | { kind: "error"; error: string }

async function runSpeakerTurn(
  ctx: SpeakerRunnerContext,
  input: {
    member: VirtualTeamMember
    prompt: string
    isWrapUp: boolean
    index: number
    transform?: (rawText: string) => string
  },
): Promise<SpeakerTurnResult> {
  const { member, isWrapUp, index } = input
  if (ctx.signal?.aborted) return { kind: "cancelled" }
  ctx.onActiveAgent?.(member.id)
  ctx.onTurnState?.(member.id, "thinking")

  let reply = ""
  try {
    reply = await ctx.executeTurn({
      specialist: member,
      prompt: input.prompt,
      isWrapUp,
      index,
      signal: ctx.signal,
    })
  } catch (error) {
    if (isAbortLike(error, ctx.signal)) {
      ctx.onTurnState?.(member.id, "idle")
      return { kind: "cancelled" }
    }
    const failure = errorMessage(error)
    ctx.onTurnState?.(member.id, "idle")
    ctx.onError?.(failure)
    return { kind: "error", error: failure }
  }

  if (ctx.signal?.aborted) {
    ctx.onTurnState?.(member.id, "idle")
    return { kind: "cancelled" }
  }

  const raw = (reply ?? "").trim()
  const text = (input.transform ? input.transform(raw) : raw).trim()
  if (!text) {
    const failure = `${member.name} returned an empty reply.`
    ctx.onTurnState?.(member.id, "idle")
    ctx.onError?.(failure)
    return { kind: "error", error: failure }
  }

  const entry: HuddleTranscriptEntry = {
    id: ctx.createId(),
    role: "specialist",
    agentId: member.id,
    speakerName: member.name,
    text,
    timestamp: ctx.now(),
    status: "complete",
  }
  ctx.onEntry?.(entry)

  if (ctx.audioEnabled !== false && ctx.speakTurn) {
    ctx.onTurnState?.(member.id, "speaking")
    try {
      await ctx.speakTurn({ specialist: member, entry, text, isWrapUp, signal: ctx.signal })
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) {
        ctx.onTurnState?.(member.id, "spoken")
        return { kind: "cancelled" }
      }
      const failure = errorMessage(error)
      ctx.onTurnState?.(member.id, "idle")
      ctx.onError?.(failure)
      return { kind: "error", error: failure }
    }
    if (ctx.signal?.aborted) {
      ctx.onTurnState?.(member.id, "spoken")
      return { kind: "cancelled" }
    }
  }

  ctx.onTurnState?.(member.id, "spoken")
  return { kind: "ok", text, entry }
}

export type RunChairOpeningInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  roster: readonly VirtualTeamId[]
  priorTurns?: readonly HuddleTranscriptEntry[]
  audioEnabled?: boolean
  executeTurn: (turn: HuddleTurnExecution) => Promise<string>
  speakTurn?: (turn: HuddleSpeakTurnInput) => Promise<void>
  onEntry?: (entry: HuddleTranscriptEntry) => void
  onDirective?: (directive: ChairDirective) => void
  onActionItems?: (items: readonly SpecialistActionItem[]) => void
  onTurnState?: (agentId: VirtualTeamId, status: HuddleTileStatus) => void
  onActiveAgent?: (agentId: VirtualTeamId | null) => void
  onError?: (message: string) => void
  signal?: AbortSignal
  now?: () => number
  createId?: () => string
}

export type RunChairOpeningResult = {
  cancelled: boolean
  entries: HuddleTranscriptEntry[]
  directive: ChairDirective
  nextSpeaker: VirtualTeamId | null
  actionItems: SpecialistActionItem[]
  error?: string
}

export async function runChairOpening(input: RunChairOpeningInput): Promise<RunChairOpeningResult> {
  const now = input.now ?? (() => Date.now())
  const createId = input.createId ?? (() => `huddle-entry-${now()}-${Math.random().toString(36).slice(2, 8)}`)
  const validation = validateHuddleRoster(input.roster)
  const emptyDirective: ChairDirective = {
    text: "",
    nextSpeaker: null,
    facts: [],
    openQuestions: [],
    readyForWrapup: false,
  }
  if (!validation.ok) {
    input.onError?.(validation.error)
    return {
      cancelled: false,
      entries: [],
      directive: emptyDirective,
      nextSpeaker: null,
      actionItems: [],
      error: validation.error,
    }
  }
  const specialists = getVirtualTeamMembers(validation.ids)
  const director = getVirtualTeamMember("director") ?? getVirtualTeamMember("sophie-reg")!
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const ctx: SpeakerRunnerContext = {
    now,
    createId,
    audioEnabled: input.audioEnabled,
    executeTurn: input.executeTurn,
    speakTurn: input.speakTurn,
    onEntry: input.onEntry,
    onTurnState: input.onTurnState,
    onActiveAgent: input.onActiveAgent,
    onError: input.onError,
    signal: input.signal,
  }
  const entries: HuddleTranscriptEntry[] = []
  let actionItems: SpecialistActionItem[] = []
  let directive = emptyDirective

  const directorTurn = await runSpeakerTurn(ctx, {
    member: director,
    prompt: buildChairOpeningPrompt({ mode, roundType, topic: input.topic, specialists }),
    isWrapUp: false,
    index: 0,
    transform: (rawText) => {
      directive = parseChairDirective(rawText, specialists)
      return directive.text || "Let's open the call and start with the first discovery question."
    },
  })
  if (directorTurn.kind === "cancelled") {
    input.onActiveAgent?.(null)
    return { cancelled: true, entries, directive, nextSpeaker: null, actionItems }
  }
  if (directorTurn.kind === "error") {
    input.onActiveAgent?.(null)
    return { cancelled: false, entries, directive, nextSpeaker: null, actionItems, error: directorTurn.error }
  }
  entries.push(directorTurn.entry)
  input.onDirective?.(directive)

  let nextSpeaker = directive.nextSpeaker
  if (nextSpeaker) {
    const target = specialists.find((member) => member.id === nextSpeaker)
    if (!target) {
      nextSpeaker = null
    } else {
      const specialistTurn = await runSpeakerTurn(ctx, {
        member: target,
        prompt: buildDiscoverySpecialistPrompt({
          mode,
          roundType,
          topic: input.topic,
          specialist: target,
          userMessage: input.topic,
          chairLeadIn: directorTurn.text,
          priorTurns: [...(input.priorTurns ?? []), ...entries],
          discoveredFacts: directive.facts,
        }),
        isWrapUp: false,
        index: 1,
      })
      if (specialistTurn.kind === "cancelled") {
        input.onActiveAgent?.(null)
        return { cancelled: true, entries, directive, nextSpeaker, actionItems }
      }
      if (specialistTurn.kind === "error") {
        input.onActiveAgent?.(null)
        return {
          cancelled: false,
          entries,
          directive,
          nextSpeaker,
          actionItems,
          error: specialistTurn.error,
        }
      }
      entries.push(specialistTurn.entry)
      const parsed = extractHuddleActionItems(specialistTurn.text)
      if (parsed.length > 0) {
        actionItems = isMockAgencyMode(mode)
          ? sortSpecialistActionItemsByPriority(parsed)
          : parsed
        input.onActionItems?.(actionItems)
      }
    }
  }

  input.onActiveAgent?.(null)
  return { cancelled: false, entries, directive, nextSpeaker, actionItems }
}

export type RunDiscoveryBeatInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  roster: readonly VirtualTeamId[]
  userMessage: string
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
  openQuestions?: readonly string[]
  beatCount?: number
  audioEnabled?: boolean
  executeTurn: (turn: HuddleTurnExecution) => Promise<string>
  speakTurn?: (turn: HuddleSpeakTurnInput) => Promise<void>
  onEntry?: (entry: HuddleTranscriptEntry) => void
  onDirective?: (directive: ChairDirective) => void
  onFacts?: (facts: readonly string[]) => void
  onOpenQuestions?: (questions: readonly string[]) => void
  onReadyForWrapUp?: (ready: boolean) => void
  onActionItems?: (items: readonly SpecialistActionItem[]) => void
  onTurnState?: (agentId: VirtualTeamId, status: HuddleTileStatus) => void
  onActiveAgent?: (agentId: VirtualTeamId | null) => void
  onError?: (message: string) => void
  signal?: AbortSignal
  now?: () => number
  createId?: () => string
}

export type RunDiscoveryBeatResult = {
  cancelled: boolean
  entries: HuddleTranscriptEntry[]
  directive: ChairDirective
  nextSpeaker: VirtualTeamId | null
  facts: string[]
  openQuestions: string[]
  readyForWrapup: boolean
  actionItems: SpecialistActionItem[]
  error?: string
}

export async function runDiscoveryBeat(
  input: RunDiscoveryBeatInput,
): Promise<RunDiscoveryBeatResult> {
  const now = input.now ?? (() => Date.now())
  const createId = input.createId ?? (() => `huddle-entry-${now()}-${Math.random().toString(36).slice(2, 8)}`)
  const validation = validateHuddleRoster(input.roster)
  const emptyDirective: ChairDirective = {
    text: "",
    nextSpeaker: null,
    facts: [],
    openQuestions: [],
    readyForWrapup: false,
  }
  const priorFacts = [...(input.discoveredFacts ?? [])]
  const priorOpen = [...(input.openQuestions ?? [])]
  if (!validation.ok) {
    input.onError?.(validation.error)
    return {
      cancelled: false,
      entries: [],
      directive: emptyDirective,
      nextSpeaker: null,
      facts: priorFacts,
      openQuestions: priorOpen,
      readyForWrapup: false,
      actionItems: [],
      error: validation.error,
    }
  }
  const specialists = getVirtualTeamMembers(validation.ids)
  const director = getVirtualTeamMember("director") ?? getVirtualTeamMember("sophie-reg")!
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const ctx: SpeakerRunnerContext = {
    now,
    createId,
    audioEnabled: input.audioEnabled,
    executeTurn: input.executeTurn,
    speakTurn: input.speakTurn,
    onEntry: input.onEntry,
    onTurnState: input.onTurnState,
    onActiveAgent: input.onActiveAgent,
    onError: input.onError,
    signal: input.signal,
  }
  const entries: HuddleTranscriptEntry[] = []
  let actionItems: SpecialistActionItem[] = []
  let directive = emptyDirective

  const chairTurn = await runSpeakerTurn(ctx, {
    member: director,
    prompt: buildChairRoutingPrompt({
      mode,
      roundType,
      topic: input.topic,
      specialists,
      userMessage: input.userMessage,
      priorTurns: input.priorTurns,
      discoveredFacts: priorFacts,
      openQuestions: priorOpen,
      beatCount: input.beatCount ?? 0,
    }),
    isWrapUp: false,
    index: 0,
    transform: (rawText) => {
      directive = parseChairDirective(rawText, specialists)
      return directive.text || "Thanks — let's keep shaping the first draft."
    },
  })
  if (chairTurn.kind === "cancelled") {
    input.onActiveAgent?.(null)
    return {
      cancelled: true,
      entries,
      directive,
      nextSpeaker: null,
      facts: priorFacts,
      openQuestions: priorOpen,
      readyForWrapup: false,
      actionItems,
    }
  }
  if (chairTurn.kind === "error") {
    input.onActiveAgent?.(null)
    return {
      cancelled: false,
      entries,
      directive,
      nextSpeaker: null,
      facts: priorFacts,
      openQuestions: priorOpen,
      readyForWrapup: false,
      actionItems,
      error: chairTurn.error,
    }
  }
  entries.push(chairTurn.entry)
  const facts = mergeHuddleTextList(priorFacts, directive.facts)
  const openQuestions = mergeHuddleTextList(priorOpen, directive.openQuestions)
  input.onDirective?.(directive)
  if (directive.facts.length > 0) input.onFacts?.(directive.facts)
  if (directive.openQuestions.length > 0) input.onOpenQuestions?.(directive.openQuestions)
  if (directive.readyForWrapup) input.onReadyForWrapUp?.(true)

  let nextSpeaker = directive.nextSpeaker
  if (nextSpeaker) {
    const target = specialists.find((member) => member.id === nextSpeaker)
    if (!target) {
      nextSpeaker = null
    } else {
      const specialistTurn = await runSpeakerTurn(ctx, {
        member: target,
        prompt: buildDiscoverySpecialistPrompt({
          mode,
          roundType,
          topic: input.topic,
          specialist: target,
          userMessage: input.userMessage,
          chairLeadIn: chairTurn.text,
          priorTurns: [...(input.priorTurns ?? []), ...entries],
          discoveredFacts: facts,
        }),
        isWrapUp: false,
        index: 1,
      })
      if (specialistTurn.kind === "cancelled") {
        input.onActiveAgent?.(null)
        return {
          cancelled: true,
          entries,
          directive,
          nextSpeaker,
          facts,
          openQuestions,
          readyForWrapup: directive.readyForWrapup,
          actionItems,
        }
      }
      if (specialistTurn.kind === "error") {
        input.onActiveAgent?.(null)
        return {
          cancelled: false,
          entries,
          directive,
          nextSpeaker,
          facts,
          openQuestions,
          readyForWrapup: directive.readyForWrapup,
          actionItems,
          error: specialistTurn.error,
        }
      }
      entries.push(specialistTurn.entry)
      const parsed = extractHuddleActionItems(specialistTurn.text)
      if (parsed.length > 0) {
        actionItems = isMockAgencyMode(mode)
          ? sortSpecialistActionItemsByPriority(parsed)
          : parsed
        input.onActionItems?.(actionItems)
      }
    }
  }

  input.onActiveAgent?.(null)
  return {
    cancelled: false,
    entries,
    directive,
    nextSpeaker,
    facts,
    openQuestions,
    readyForWrapup: directive.readyForWrapup,
    actionItems,
  }
}

export type RunWrapUpPlanInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  roster: readonly VirtualTeamId[]
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
  openQuestions?: readonly string[]
  actionItems?: readonly SpecialistActionItem[]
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

export type RunWrapUpPlanResult = {
  cancelled: boolean
  entries: HuddleTranscriptEntry[]
  actionItems: SpecialistActionItem[]
  wrapUpPlan: string
  error?: string
}

export async function runWrapUpPlan(input: RunWrapUpPlanInput): Promise<RunWrapUpPlanResult> {
  const now = input.now ?? (() => Date.now())
  const createId = input.createId ?? (() => `huddle-entry-${now()}-${Math.random().toString(36).slice(2, 8)}`)
  const validation = validateHuddleRoster(input.roster)
  let actionItems: SpecialistActionItem[] = [...(input.actionItems ?? [])]
  if (!validation.ok) {
    input.onError?.(validation.error)
    return { cancelled: false, entries: [], actionItems, wrapUpPlan: "", error: validation.error }
  }
  const specialists = getVirtualTeamMembers(validation.ids)
  const director = getVirtualTeamMember("director") ?? getVirtualTeamMember("sophie-reg")!
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const ctx: SpeakerRunnerContext = {
    now,
    createId,
    audioEnabled: input.audioEnabled,
    executeTurn: input.executeTurn,
    speakTurn: input.speakTurn,
    onEntry: input.onEntry,
    onTurnState: input.onTurnState,
    onActiveAgent: input.onActiveAgent,
    onError: input.onError,
    signal: input.signal,
  }
  const entries: HuddleTranscriptEntry[] = []
  const turn = await runSpeakerTurn(ctx, {
    member: director,
    prompt: buildWrapUpPlanPrompt({
      mode,
      roundType,
      topic: input.topic,
      specialists,
      priorTurns: input.priorTurns,
      discoveredFacts: input.discoveredFacts,
      openQuestions: input.openQuestions,
    }),
    isWrapUp: true,
    index: 0,
  })
  if (turn.kind === "cancelled") {
    input.onActiveAgent?.(null)
    return { cancelled: true, entries, actionItems, wrapUpPlan: "" }
  }
  if (turn.kind === "error") {
    input.onActiveAgent?.(null)
    return { cancelled: false, entries, actionItems, wrapUpPlan: "", error: turn.error }
  }
  entries.push(turn.entry)
  const parsed = extractHuddleActionItems(turn.text)
  if (parsed.length > 0) {
    const merged = mergeSpecialistActionItems(actionItems, parsed)
    actionItems = isMockAgencyMode(mode)
      ? sortSpecialistActionItemsByPriority(merged)
      : merged
    input.onActionItems?.(actionItems)
  }
  input.onActiveAgent?.(null)
  return { cancelled: false, entries, actionItems, wrapUpPlan: turn.text }
}

export function buildHuddleActionPrompt(item: SpecialistActionItem) {
  const member = getVirtualTeamMember(item.agentId)
  const owner = member ? `${member.name} (${item.agentId})` : item.agentId
  const detail = item.detail && item.detail !== item.title ? ` — ${item.detail}` : ""
  return `Huddle action item for ${owner} [${item.priority}]: ${item.title}${detail}`
}

export type FormatHuddleMinutesInput = {
  mode: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  participants: readonly (VirtualTeamId | string)[]
  entries: readonly HuddleTranscriptEntry[]
  actionItems: readonly SpecialistActionItem[]
  discoveredFacts?: readonly string[]
  openQuestions?: readonly string[]
  wrapUpPlan?: string
}

function formatHuddleTimestamp(timestamp: number) {
  if (!Number.isFinite(timestamp)) return "—"
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return "—"
  return `${date.toISOString().replace("T", " ").slice(0, 16)} UTC`
}

function extractWrapUpSection(plan: string, matcher: RegExp) {
  const sections: Array<{ heading: string; lines: string[] }> = []
  let current: { heading: string; lines: string[] } | null = null
  for (const line of plan.split(/\r?\n/)) {
    const heading =
      line.match(/^\s*#{1,6}\s+(.+?)\s*#*\s*$/)?.[1] ??
      line.match(/^\s*\*\*([^*]+)\*\*\s*:?\s*$/)?.[1] ??
      line.match(/^\s*\d+[.)]\s*\*\*([^*]+)\*\*/)?.[1]
    if (heading) {
      current = { heading: heading.trim(), lines: [] }
      sections.push(current)
      continue
    }
    if (current) current.lines.push(line)
  }
  const found = sections.find((section) => matcher.test(section.heading))
  if (!found) return ""
  return found.lines.join("\n").trim()
}

export function formatHuddleMinutesMarkdown(input: FormatHuddleMinutesInput): string {
  const modeLabel = huddleModeExportName(input.mode)
  const roundLabel = huddleRoundLabel(input.roundType ?? "kickoff")
  const topic = singleLine(input.topic, "Team Huddle")
  const participants = input.participants
    .map((id) => {
      const member = getVirtualTeamMember(id)
      return member ? `${member.name} · ${member.title} (${member.id})` : singleLine(String(id))
    })
    .join(", ")
  const facts = (input.discoveredFacts ?? []).map((fact) => fact.trim()).filter(Boolean)
  const openQuestions = (input.openQuestions ?? []).map((question) => question.trim()).filter(Boolean)
  const wrapUpPlan = (input.wrapUpPlan ?? "").trim()
  const lines: string[] = [
    `# Team Huddle Minutes — ${modeLabel}`,
    "",
    `- **Mode:** ${modeLabel}`,
    `- **Call Round:** ${roundLabel}`,
    `- **Topic:** ${topic}`,
    `- **Participants:** ${participants || "—"}`,
    `- **Turns:** ${input.entries.length}`,
    "",
    "## Transcript",
    "",
  ]
  if (input.entries.length === 0) {
    lines.push("_No transcript turns recorded._", "")
  } else {
    for (const entry of input.entries) {
      const member =
        entry.role === "specialist" && entry.agentId ? getVirtualTeamMember(entry.agentId) : undefined
      const speaker =
        entry.role === "specialist" && entry.agentId
          ? member
            ? `${member.name} · ${member.title} (${member.id})`
            : `${entry.speakerName} (${entry.agentId})`
          : entry.speakerName || "You"
      lines.push(
        `### ${formatHuddleTimestamp(entry.timestamp)} — ${speaker}`,
        "",
        entry.text.trim() || "—",
        "",
      )
    }
  }
  lines.push("## Uncovered Facts / Decisions", "")
  if (facts.length === 0) {
    lines.push("_No facts or decisions recorded yet._", "")
  } else {
    for (const fact of facts) lines.push(`- ${fact}`)
    lines.push("")
  }
  lines.push("## Open Unknowns", "")
  if (openQuestions.length === 0) {
    lines.push("_No open unknowns recorded yet._", "")
  } else {
    for (const question of openQuestions) lines.push(`- ${question}`)
    lines.push("")
  }
  if (wrapUpPlan) {
    const scopedPlan =
      extractWrapUpSection(wrapUpPlan, /scoped draft plan|first[- ]?draft plan|next[- ]iteration plan/i) ||
      wrapUpPlan
    const agenda =
      extractWrapUpSection(wrapUpPlan, /follow[- ]?up review call agenda|agenda for follow|next call focus/i) ||
      "_To be confirmed on the follow-up review call._"
    lines.push("## Scoped Draft Plan", "", scopedPlan, "")
    lines.push("## Follow-Up Review Call Agenda", "", agenda, "")
  }
  const gapMode = isMockAgencyMode(input.mode)
  lines.push(gapMode ? "## Prioritized Gap List" : "## Specialist Action Items", "")
  const items = gapMode
    ? sortSpecialistActionItemsByPriority(input.actionItems)
    : [...input.actionItems]
  if (items.length === 0) {
    lines.push(gapMode ? "_No agency gaps recorded._" : "_No action items recorded._")
  } else {
    for (const item of items) {
      lines.push(`- **[${item.agentId} | ${item.priority}]** ${item.title} — ${item.detail}`)
    }
  }
  return `${lines.join("\n").trimEnd()}\n`
}

export { parseSpecialistActionItems as parseHuddleSpecialistActionItems }
export type { HuddleRoundType } from "./huddle-state"
