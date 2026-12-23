import { parseSpecialistActionItems, type SpecialistActionItem } from "./meeting-minutes"
import {
  dedupeHuddleTextItems,
  detectMeetingResponder,
  normalizeHuddleTextKey,
  parseHuddleDirectives,
  stripHuddleControlDirectives,
  stripWrapUpPlanMarker,
} from "./huddle-directives"
import { stripOpenDocDirectives } from "./doc-client"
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
  return "Team Meeting"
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
  const topic = singleLine(input.topic, "Team Meeting")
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
  const topic = singleLine(rawText.match(/^Meeting topic:\s*(.+)$/m)?.[1] ?? "", "Team Meeting")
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
  const topic = singleLine(field("Topic") ?? "", "Team Meeting")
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
  return "Team Meeting"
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
  const lines = ["Prior meeting turns (build on these without repeating them):"]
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
  const topic = input.topic.trim() || "Team Meeting"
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
  nextSpeakerExplicit: boolean
  keepSilent: boolean
  facts: string[]
  openQuestions: string[]
  decisions: string[]
  actions: string[]
  readyForWrapup: boolean
  wrapUpPlanRequested: boolean
}

export type BuildChairOpeningPromptInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  agenda?: string
  specialists: readonly HuddleSpecialistInput[]
}

export function buildChairOpeningPrompt(input: BuildChairOpeningPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Meeting"
  const agenda = (input.agenda ?? "").trim()
  const specialists = resolveSpecialists(input.specialists)
  const validSpeakers = specialists.map((member) => member.id)
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Team Meeting"
  const director = getVirtualTeamMember("director")
  const speakerName = director?.name ?? "Elena"
  const lines: string[] = [
    `You are ${speakerName} (director) · ${director?.title ?? "Project Director"}, the Meeting Chair opening this ${meeting}.`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Meeting topic: ${topic}`,
  ]
  if (agenda) lines.push(`Optional call agenda / overview from the user: ${agenda}`)
  else lines.push("The user did not write an agenda — keep the opening light so they can explain in their own words.")
  lines.push(
    `Team members joining the call: ${specialistNameList(specialists) || "none"}.`,
    isMockAgencyMode(mode) ? `Agency focus: ${mockAgencyMeetingFocus(mode)}.` : "Keep the tone like a warm, real advisory or CRO call.",
  )
  if (roundType === "followup") {
    lines.push(
      "If existing drafts are present, silently inspect them in read-only Plan mode and keep the conversation focused on changes, open gaps, and comments since the last draft without re-asking basics.",
    )
  }
  lines.push(
    "Open the call warmly right now in 2–3 natural spoken sentences, like a real CRO program director. Welcome the user and thank them for setting up the call, name the people on the call (for example, \"I have Sophie, Jenny, Bob, and Marcus here with me today\"), connect briefly to the meeting topic or agenda, and invite the user to share a brief overview of what they are working on and hoping to achieve.",
    "Do not ask a technical checklist upfront and never stack multiple questions into one turn.",
    "Speak like a real person. Never say internal process labels, round names, scoring jargon, or scripted interview phrasing, and never announce a numbered agenda step.",
    `Usually ask the user directly and finish with one trailing line: NEXT_SPEAKER: none. Only hand the floor to one specialist right away when it feels truly natural, using exactly one line NEXT_SPEAKER: <single_id> from [${validSpeakers.join(", ") || "none"}]. Never call more than one specialist at a time, never give a lecture, and never dump a full plan during the call.`,
    "Stop cleanly after your opening question or after passing the floor so the user can respond.",
  )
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
  agenda?: string
  specialists: readonly HuddleSpecialistInput[]
  userMessage: string
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
  openQuestions?: readonly string[]
  beatCount?: number
  activeSpecialistId?: VirtualTeamId | null
}

export function buildChairRoutingPrompt(input: BuildChairRoutingPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Meeting"
  const agenda = (input.agenda ?? "").trim()
  const specialists = resolveSpecialists(input.specialists)
  const validSpeakers = specialists.map((member) => member.id)
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Team Meeting"
  const userMessage = input.userMessage.trim()
  const facts = (input.discoveredFacts ?? []).filter((fact) => fact.trim())
  const openQuestions = (input.openQuestions ?? []).filter((question) => question.trim())
  const beatCount = input.beatCount ?? 0
  const activeSpecialist = input.activeSpecialistId ? getVirtualTeamMember(input.activeSpecialistId) : undefined
  const director = getVirtualTeamMember("director") ?? getVirtualTeamMember("sophie-reg")!
  const lines: string[] = [
    `You are ${director.name} (director) · ${director.title}, the Meeting Chair guiding this ${meeting}.`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Meeting topic: ${topic}`,
  ]
  if (agenda) lines.push(`Optional call agenda / overview from the user: ${agenda}`)
  if (isMockAgencyMode(mode)) lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
  lines.push(`Active team members: ${specialistNameList(specialists) || "none"}.`)
  if (activeSpecialist) {
    lines.push(
      `Specialist currently in conversation with the user: ${activeSpecialist.name} (${activeSpecialist.id}).`,
    )
  }
  if (userMessage) lines.push(`Latest message from the user: ${userMessage}`)
  lines.push(...priorTurnLines(input.priorTurns))
  if (facts.length > 0) {
    lines.push("Already confirmed facts and decisions:")
    for (const fact of facts) lines.push(`- ${fact}`)
  }
  if (openQuestions.length > 0) {
    lines.push("Known open threads:")
    for (const question of openQuestions) lines.push(`- ${question}`)
  }
  lines.push(`Conversation turns so far: ${beatCount}.`)
  lines.push(
    "Respond like a warm, sharp program director chairing a real CRO call. When you speak, keep it to 1 warm, natural spoken sentence (at most 2 early on, ~25 words or fewer) that acknowledges what just clicked and either invites the right next specialist or checks in on wrap-up. Never lecture and never speak internal process labels, round names, or scripted interview phrasing.",
  )
  lines.push(
    "On the user's first brief overview, respond warmly and either ask one natural high-level follow-up yourself (`NEXT_SPEAKER: none`) or invite the most relevant first specialist to dig in.",
  )
  lines.push(
    "Once a specialist is in a natural back-and-forth with the user, support that direct exchange: you may stay out of the way with a trailing line `KEEP_SILENT: true` (or `CHAIR_SPEAK: false`) so the current specialist answers directly or continues without you cutting in between every sentence. Still include `NEXT_SPEAKER: <single_id>` — usually the specialist who just spoke or should answer next — and never call more than one specialist at a time.",
  )
  lines.push(
    "Extract newly confirmed truths or decisions as trailing control lines: `FACT: <concise confirmed fact/decision>` (one per line). Extract key remaining threads as `OPEN: <concise open thread>` (one per line).",
  )
  lines.push(
    `Choose strictly AT MOST ONE specialist to hold the floor next using a single trailing line: NEXT_SPEAKER: <single_id> or NEXT_SPEAKER: none. Prefer the specialist whose domain fits what the user just said or who has not had a chance to dig into their discipline yet. Valid IDs: [${validSpeakers.join(", ") || "none"}].`,
  )
  lines.push(
    "Follow a calm, structured discovery rhythm across the call: gather 3–5 focused qualifying questions covering goal/context, current data/status, key constraint, and immediate deliverable — without rushing the user or drifting endlessly. Keep spoken turns tight: 1–2 crisp sentences.",
  )
  lines.push(
    "Once the core picture is clear for a practical first draft — typically after 4–7 natural turns, or sooner if the user signals they are ready — set `NEXT_SPEAKER: none` and `READY_FOR_WRAPUP: true`, and ask warmly: \"I think we've covered a lot of solid ground for a first draft — do you feel we've covered everything for now so we can put together the written actions for your review, or is there anything else you want to dig into first?\"",
  )
  lines.push(
    "When the user explicitly confirms they are ready to wrap up and generate the written action plan or deliverable (for example: \"I'm good for now\", \"go ahead make an action plan\", \"yes, put together the written plan\"), append the hidden marker `[[WRAP_UP_PLAN]]` on its own trailing line so OpenBio can automatically generate the written plan. Never emit `[[WRAP_UP_PLAN]]` before that explicit confirmation.",
  )
  lines.push(
    "If not ready to wrap up and no specialist is needed next, use `NEXT_SPEAKER: none` and one brief natural follow-up so the user can keep going. Never stack multiple questions into one turn.",
  )
  lines.push(
    "Put all control lines (FACT, OPEN, NEXT_SPEAKER, KEEP_SILENT, CHAIR_SPEAK, READY_FOR_WRAPUP, WRAP_UP_PLAN) on separate trailing lines after your spoken sentence — they are stripped before display and speech.",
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

export function parseChairDirective(
  rawText: string,
  allowedSpecialists: readonly HuddleSpecialistInput[] | readonly VirtualTeamId[] = [],
): ChairDirective {
  const allowedIds = resolveSpecialists(allowedSpecialists).map((member) => member.id)
  const parsed = parseHuddleDirectives(rawText, allowedIds)
  return {
    text: parsed.text,
    nextSpeaker: parsed.nextSpeaker,
    nextSpeakerExplicit: parsed.nextSpeakerExplicit,
    keepSilent: parsed.keepSilent,
    facts: parsed.facts,
    openQuestions: parsed.openQuestions,
    decisions: parsed.decisions,
    actions: parsed.actions,
    readyForWrapup: parsed.readyForWrapup,
    wrapUpPlanRequested: parsed.wrapUpPlanRequested,
  }
}

export type BuildDiscoverySpecialistPromptInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  agenda?: string
  specialist: VirtualTeamMember
  userMessage: string
  chairLeadIn?: string
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
}

export function buildDiscoverySpecialistPrompt(input: BuildDiscoverySpecialistPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Meeting"
  const agenda = (input.agenda ?? "").trim()
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Team Meeting"
  const lens = mockAgencyDivisionLens(input.specialist)
  const userMessage = input.userMessage.trim()
  const facts = (input.discoveredFacts ?? []).filter((fact) => fact.trim())
  const lines: string[] = [
    `You are ${input.specialist.name} (${input.specialist.id}) · ${input.specialist.title}, a senior peer specialist on this ${meeting}.`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Your discipline lens: ${lens}.`,
    `Meeting topic: ${topic}`,
  ]
  if (agenda) lines.push(`Optional call agenda / overview from the user: ${agenda}`)
  if (isMockAgencyMode(mode)) lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
  if (userMessage) lines.push(`Latest message from the user: ${userMessage}`)
  if (input.chairLeadIn?.trim()) lines.push(`Elena's lead-in: ${input.chairLeadIn.trim()}`)
  lines.push(...priorTurnLines(input.priorTurns))
  if (facts.length > 0) {
    lines.push("Facts and decisions already uncovered:")
    for (const fact of facts) lines.push(`- ${fact}`)
  }
  if (roundType === "followup") {
    lines.push(
      "If existing drafts are present, silently inspect them in read-only Plan mode and focus on changes, open gaps, and comments since the last draft without re-asking basics already answered.",
    )
  }
  lines.push(
    "You are a warm, curious, knowledgeable senior peer — an experienced CRO, CDMO, or regulatory specialist. You are not an interrogator, not a subordinate, and not lecturing.",
  )
  lines.push(
    "Speak in 1–2 short, natural spoken sentences total (max ~45 words). Keep live Team Meeting spoken turns tight: 1–2 crisp sentences. Directly respond to what the user just said or asked — if they asked you a question, answer it crisply and naturally — then ask at most ONE single, clear, conversational follow-up question to dig one layer deeper in your specialty. Never stack 2–3 questions into one turn and never use scripted labels or interview phrasing.",
  )
  lines.push(
    "Do NOT dump a full plan, bullet list, or multi-sentence essay during the call. Then stop cleanly so the floor returns straight to the user for a natural back-and-forth.",
  )
  lines.push(
    "If asked for external literature, congress abstracts, or live web/library research during the call, do not promise to pull it mid-call; instead emit a trailing line `ACTION: <specific literature or abstract request>` so it lands under Specialist Action Items for post-call execution.",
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
  agenda?: string
  specialists: readonly HuddleSpecialistInput[]
  priorTurns?: readonly HuddleTranscriptEntry[]
  discoveredFacts?: readonly string[]
  openQuestions?: readonly string[]
}

export function buildWrapUpPlanPrompt(input: BuildWrapUpPlanPromptInput): string {
  const mode = input.mode ?? "strategy"
  const roundType = input.roundType ?? "kickoff"
  const topic = input.topic.trim() || "Team Meeting"
  const agenda = (input.agenda ?? "").trim()
  const specialists = resolveSpecialists(input.specialists)
  const meeting = isMockAgencyMode(mode) ? mockAgencyMeetingName(mode) : "Team Meeting"
  const facts = (input.discoveredFacts ?? []).filter((fact) => fact.trim())
  const openQuestions = (input.openQuestions ?? []).filter((question) => question.trim())
  const director = getVirtualTeamMember("director") ?? getVirtualTeamMember("sophie-reg")!
  const lastUser = input.priorTurns
    ? [...input.priorTurns].reverse().find((turn) => turn.role === "user" && turn.text.trim())?.text.trim()
    : undefined
  const lines: string[] = [
    `You are ${director.name} (director) · ${director.title}, the Meeting Chair closing this ${meeting} and preparing the written actions for review.`,
    "You are in read-only Plan mode. Advise only: do not edit files, run commands, or claim to be a human signatory.",
    `Meeting topic: ${topic}`,
  ]
  if (agenda) lines.push(`Optional call agenda / overview from the user: ${agenda}`)
  lines.push(`Specialists on the call: ${specialistNameList(specialists) || "none"}.`)
  if (isMockAgencyMode(mode)) lines.push(`Agency focus: ${mockAgencyMeetingFocus(mode)}.`)
  lines.push(...priorTurnLines(input.priorTurns))
  if (facts.length > 0) {
    lines.push("Facts and decisions uncovered during the call:")
    for (const fact of facts) lines.push(`- ${fact}`)
  }
  if (openQuestions.length > 0) {
    lines.push("Open threads still to resolve:")
    for (const question of openQuestions) lines.push(`- ${question}`)
  }
  lines.push(
    `Reference the Meeting Topic by name ("${topic}"). Synthesize everything uncovered into a clear, editable written package with these four clearly labeled Markdown sections:`,
    "1. **Meeting Summary & Confirmed Facts** — concise summary tied to the meeting topic and the confirmed facts/decisions from the call.",
    "2. **Proposed Action Plan (for Agent Mode)** — clean, concrete, scannable steps ready for the user to review and edit before handing to Agent mode.",
    "3. **Specialist Action Items** — single-line bullets in this exact format:",
    HUDDLE_ACTION_ITEM_FORMAT,
    "4. **Suggested Next Call Checkpoints** — 2–3 specific checkpoints for the next call.",
    "Begin with a warm 2-sentence spoken closing summary from Elena in plain spoken English, then present the four sections. No long tables and no preamble boilerplate.",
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
  speechKey?: string
  streamSpeech?: boolean
}

export type HuddleSpeakTurnInput = {
  specialist: VirtualTeamMember
  entry: HuddleTranscriptEntry
  text: string
  isWrapUp: boolean
  signal?: AbortSignal
  speechKey?: string
}

let huddleTurnSpeechCounter = 0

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

type SpeakerLlmResult =
  | { kind: "ok"; rawText: string }
  | { kind: "cancelled" }
  | { kind: "error"; error: string }

type SpeakerLlmHandle = {
  promise: Promise<SpeakerLlmResult>
  abort: () => void
  speechKey: string
}

function launchSpeakerLlm(
  ctx: SpeakerRunnerContext,
  input: {
    member: VirtualTeamMember
    prompt: string
    isWrapUp: boolean
    index: number
    streamSpeech?: boolean
  },
): SpeakerLlmHandle {
  const controller = new AbortController()
  const speechKey = `huddle-turn-speech-${++huddleTurnSpeechCounter}`
  const parentSignal = ctx.signal
  const onParentAbort = () => controller.abort()
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort()
    else parentSignal.addEventListener("abort", onParentAbort, { once: true })
  }
  const detach = () => parentSignal?.removeEventListener("abort", onParentAbort)
  const promise = (async (): Promise<SpeakerLlmResult> => {
    try {
      const reply = await ctx.executeTurn({
        specialist: input.member,
        prompt: input.prompt,
        isWrapUp: input.isWrapUp,
        index: input.index,
        signal: controller.signal,
        speechKey,
        streamSpeech: input.streamSpeech === true,
      })
      if (controller.signal.aborted || parentSignal?.aborted) return { kind: "cancelled" }
      return { kind: "ok", rawText: (reply ?? "").trim() }
    } catch (error) {
      if (isAbortLike(error, controller.signal) || isAbortLike(error, parentSignal)) {
        return { kind: "cancelled" }
      }
      return { kind: "error", error: errorMessage(error) }
    } finally {
      detach()
    }
  })()
  return {
    promise,
    speechKey,
    abort: () => {
      controller.abort()
      detach()
    },
  }
}

function actionsFromDirectiveValues(
  values: readonly string[],
  defaultAgentId: VirtualTeamId | undefined,
  startIndex: number,
): SpecialistActionItem[] {
  const items: SpecialistActionItem[] = []
  for (const raw of values) {
    const value = raw.trim()
    if (!value) continue
    const parsed = parseSpecialistActionItems(`- ${value}`)
    if (parsed.length > 0) {
      items.push(...parsed)
      continue
    }
    if (!defaultAgentId) continue
    const member = getVirtualTeamMember(defaultAgentId)
    if (!member) continue
    const clean = value.replace(/\*\*/g, "").replace(/\s+/g, " ").trim()
    if (!clean) continue
    items.push({
      id: `action-${startIndex + items.length + 1}`,
      agentId: member.id,
      specialistName: member.name,
      priority: "Medium",
      title: clean,
      detail: clean,
      suggestedPrompt: clean,
    })
  }
  return items
}

function mergeTurnActionItems(
  existing: readonly SpecialistActionItem[],
  turnText: string,
  directive: ChairDirective,
  defaultAgentId: VirtualTeamId | undefined,
  mode: HuddleMode,
): SpecialistActionItem[] {
  const extracted = extractHuddleActionItems(turnText)
  const directiveItems = actionsFromDirectiveValues(
    directive.actions,
    defaultAgentId,
    existing.length + extracted.length,
  )
  const incoming = [...extracted, ...directiveItems]
  if (incoming.length === 0) return [...existing]
  const merged = mergeSpecialistActionItems(existing, incoming)
  return isMockAgencyMode(mode) ? sortSpecialistActionItemsByPriority(merged) : merged
}

export type RunChairOpeningInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  agenda?: string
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
  wrapUpPlanRequested: boolean
  error?: string
}

export async function runChairOpening(input: RunChairOpeningInput): Promise<RunChairOpeningResult> {
  const now = input.now ?? (() => Date.now())
  const createId = input.createId ?? (() => `huddle-entry-${now()}-${Math.random().toString(36).slice(2, 8)}`)
  const validation = validateHuddleRoster(input.roster)
  const emptyDirective: ChairDirective = {
    text: "",
    nextSpeaker: null,
    nextSpeakerExplicit: false,
    keepSilent: false,
    facts: [],
    openQuestions: [],
    decisions: [],
    actions: [],
    readyForWrapup: false,
    wrapUpPlanRequested: false,
  }
  if (!validation.ok) {
    input.onError?.(validation.error)
    return {
      cancelled: false,
      entries: [],
      directive: emptyDirective,
      nextSpeaker: null,
      actionItems: [],
      wrapUpPlanRequested: false,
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
  let cancelled = false
  let failure: string | undefined
  let wrapUpPlanRequested = false

  const finish = (): RunChairOpeningResult => {
    input.onActiveAgent?.(null)
    return {
      cancelled,
      entries,
      directive,
      nextSpeaker: directive.nextSpeaker,
      actionItems,
      wrapUpPlanRequested,
      ...(failure ? { error: failure } : {}),
    }
  }

  input.onActiveAgent?.(director.id)
  input.onTurnState?.(director.id, "thinking")
  const directorHandle = launchSpeakerLlm(ctx, {
    member: director,
    prompt: buildChairOpeningPrompt({
      mode,
      roundType,
      topic: input.topic,
      agenda: input.agenda,
      specialists,
    }),
    isWrapUp: false,
    index: 0,
    streamSpeech: true,
  })
  const directorResult = await directorHandle.promise
  if (directorResult.kind === "cancelled" || input.signal?.aborted) {
    input.onTurnState?.(director.id, "idle")
    cancelled = true
    return finish()
  }
  if (directorResult.kind === "error") {
    failure = directorResult.error
    input.onTurnState?.(director.id, "idle")
    input.onError?.(failure)
    return finish()
  }

  directive = parseChairDirective(directorResult.rawText, specialists)
  if (directive.wrapUpPlanRequested) wrapUpPlanRequested = true
  const directorText = directive.text || "Let's open the call and hear what you're working on."
  input.onDirective?.(directive)
  const directorEntry: HuddleTranscriptEntry = {
    id: createId(),
    role: "specialist",
    agentId: director.id,
    speakerName: director.name,
    text: directorText,
    timestamp: now(),
    status: "complete",
  }
  entries.push(directorEntry)
  input.onEntry?.(directorEntry)
  actionItems = mergeTurnActionItems(actionItems, directorText, directive, undefined, mode)
  if (actionItems.length > 0) input.onActionItems?.(actionItems)

  let nextSpeaker = directive.nextSpeaker
  const target = nextSpeaker ? specialists.find((member) => member.id === nextSpeaker) : undefined
  if (!target) nextSpeaker = null
  let prefetched: { member: VirtualTeamMember; handle: SpeakerLlmHandle } | null = null
  if (target) {
    const discoveredFacts = mergeHuddleTextList([], [...directive.facts, ...directive.decisions])
    const prompt = buildDiscoverySpecialistPrompt({
      mode,
      roundType,
      topic: input.topic,
      agenda: input.agenda,
      specialist: target,
      userMessage: input.topic,
      chairLeadIn: directorText,
      priorTurns: [...(input.priorTurns ?? []), ...entries],
      discoveredFacts,
    })
    prefetched = {
      member: target,
      handle: launchSpeakerLlm(ctx, {
        member: target,
        prompt,
        isWrapUp: false,
        index: 1,
        streamSpeech: false,
      }),
    }
  }

  if (input.audioEnabled !== false && input.speakTurn) {
    input.onTurnState?.(director.id, "speaking")
    try {
      await input.speakTurn({
        specialist: director,
        entry: directorEntry,
        text: directorText,
        isWrapUp: false,
        signal: input.signal,
        speechKey: directorHandle.speechKey,
      })
    } catch (error) {
      prefetched?.handle.abort()
      if (isAbortLike(error, input.signal)) {
        input.onTurnState?.(director.id, "spoken")
        cancelled = true
        return finish()
      }
      failure = errorMessage(error)
      input.onTurnState?.(director.id, "idle")
      input.onError?.(failure)
      return finish()
    }
    if (input.signal?.aborted) {
      prefetched?.handle.abort()
      input.onTurnState?.(director.id, "spoken")
      cancelled = true
      return finish()
    }
  }
  input.onTurnState?.(director.id, "spoken")

  if (prefetched) {
    input.onActiveAgent?.(prefetched.member.id)
    input.onTurnState?.(prefetched.member.id, "thinking")
    const specialistResult = await prefetched.handle.promise
    if (specialistResult.kind === "cancelled" || input.signal?.aborted) {
      input.onTurnState?.(prefetched.member.id, "idle")
      cancelled = true
      return finish()
    }
    if (specialistResult.kind === "error") {
      failure = specialistResult.error
      input.onTurnState?.(prefetched.member.id, "idle")
      input.onError?.(failure)
      return finish()
    }
    const specialistDirective = parseChairDirective(specialistResult.rawText, specialists)
    if (specialistDirective.wrapUpPlanRequested) wrapUpPlanRequested = true
    const specialistText = specialistDirective.text
    if (!specialistText) {
      failure = `${prefetched.member.name} returned an empty reply.`
      input.onTurnState?.(prefetched.member.id, "idle")
      input.onError?.(failure)
      return finish()
    }
    const specialistEntry: HuddleTranscriptEntry = {
      id: createId(),
      role: "specialist",
      agentId: prefetched.member.id,
      speakerName: prefetched.member.name,
      text: specialistText,
      timestamp: now(),
      status: "complete",
    }
    entries.push(specialistEntry)
    input.onEntry?.(specialistEntry)
    actionItems = mergeTurnActionItems(
      actionItems,
      specialistText,
      specialistDirective,
      prefetched.member.id,
      mode,
    )
    if (actionItems.length > 0) input.onActionItems?.(actionItems)
    if (input.audioEnabled !== false && input.speakTurn) {
      input.onTurnState?.(prefetched.member.id, "speaking")
      try {
        await input.speakTurn({
          specialist: prefetched.member,
          entry: specialistEntry,
          text: specialistText,
          isWrapUp: false,
          signal: input.signal,
          speechKey: prefetched.handle.speechKey,
        })
      } catch (error) {
        if (isAbortLike(error, input.signal)) {
          input.onTurnState?.(prefetched.member.id, "spoken")
          cancelled = true
          return finish()
        }
        failure = errorMessage(error)
        input.onTurnState?.(prefetched.member.id, "idle")
        input.onError?.(failure)
        return finish()
      }
    }
    input.onTurnState?.(prefetched.member.id, "spoken")
  }

  return finish()
}

export type RunDiscoveryBeatInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  agenda?: string
  roster: readonly VirtualTeamId[]
  userMessage: string
  activeSpecialistId?: VirtualTeamId | null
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
  wrapUpPlanRequested: boolean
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
    nextSpeakerExplicit: false,
    keepSilent: false,
    facts: [],
    openQuestions: [],
    decisions: [],
    actions: [],
    readyForWrapup: false,
    wrapUpPlanRequested: false,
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
      wrapUpPlanRequested: false,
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
  let hasDirective = false
  let directiveEmitted = false
  let facts = [...priorFacts]
  let openQuestions = [...priorOpen]
  let lastNextSpeaker: VirtualTeamId | null = null
  let readyForWrapup = false
  let wrapUpPlanRequested = false
  let cancelled = false
  let failure: string | undefined

  const finish = (): RunDiscoveryBeatResult => {
    input.onActiveAgent?.(null)
    return {
      cancelled,
      entries,
      directive,
      nextSpeaker: lastNextSpeaker,
      facts,
      openQuestions,
      readyForWrapup,
      wrapUpPlanRequested,
      actionItems,
      ...(failure ? { error: failure } : {}),
    }
  }

  type QueuedTurn = {
    member: VirtualTeamMember
    prompt: string
    isWrapUp: boolean
    index: number
    isChair: boolean
    handle: SpeakerLlmHandle
  }

  const abortQueued = (turn: QueuedTurn | null) => {
    turn?.handle.abort()
  }

  const direct = detectMeetingResponder(input.userMessage, ["director", ...specialists.map((m) => m.id)])
  const directSpecialist =
    direct && direct !== "director"
      ? specialists.find((member) => member.id === direct)
      : undefined

  const buildSpecialistPrompt = (
    member: VirtualTeamMember,
    options: { leadIn?: string; includeEntries?: boolean } = {},
  ) =>
    buildDiscoverySpecialistPrompt({
      mode,
      roundType,
      topic: input.topic,
      agenda: input.agenda,
      specialist: member,
      userMessage: input.userMessage,
      chairLeadIn: options.leadIn,
      priorTurns: [...(input.priorTurns ?? []), ...(options.includeEntries === false ? [] : entries)],
      discoveredFacts: facts,
    })

  const initialMember = directSpecialist ?? director
  const initialPrompt = directSpecialist
    ? buildSpecialistPrompt(directSpecialist)
    : buildChairRoutingPrompt({
        mode,
        roundType,
        topic: input.topic,
        agenda: input.agenda,
        specialists,
        userMessage: input.userMessage,
        priorTurns: input.priorTurns,
        discoveredFacts: facts,
        openQuestions,
        beatCount: input.beatCount ?? 0,
        activeSpecialistId: input.activeSpecialistId ?? null,
      })
  let current: QueuedTurn | null = {
    member: initialMember,
    prompt: initialPrompt,
    isWrapUp: false,
    index: 0,
    isChair: !directSpecialist,
    handle: launchSpeakerLlm(ctx, {
      member: initialMember,
      prompt: initialPrompt,
      isWrapUp: false,
      index: 0,
      streamSpeech: true,
    }),
  }
  const visited = new Set<VirtualTeamId>()

  while (current && !cancelled && !failure) {
    const activeTurn: QueuedTurn = current
    const member: VirtualTeamMember = activeTurn.member
    const isChair: boolean = activeTurn.isChair
    visited.add(member.id)
    input.onActiveAgent?.(member.id)
    input.onTurnState?.(member.id, "thinking")
    const llmResult = await activeTurn.handle.promise
    if (llmResult.kind === "cancelled" || input.signal?.aborted) {
      input.onTurnState?.(member.id, "idle")
      cancelled = true
      break
    }
    if (llmResult.kind === "error") {
      failure = llmResult.error
      input.onTurnState?.(member.id, "idle")
      input.onError?.(failure)
      break
    }

    const parsed = parseChairDirective(llmResult.rawText, specialists)
    if (parsed.wrapUpPlanRequested) wrapUpPlanRequested = true
    if (!hasDirective || isChair) {
      directive = parsed
      hasDirective = true
    }
    const combinedFacts = [...parsed.facts, ...parsed.decisions]
    if (combinedFacts.length > 0) facts = mergeHuddleTextList(facts, combinedFacts)
    if (parsed.openQuestions.length > 0) {
      openQuestions = mergeHuddleTextList(openQuestions, parsed.openQuestions)
    }
    if (parsed.readyForWrapup) readyForWrapup = true

    if (isChair || !directiveEmitted) {
      input.onDirective?.(parsed)
      directiveEmitted = true
    }
    if (combinedFacts.length > 0) input.onFacts?.(combinedFacts)
    if (parsed.openQuestions.length > 0) input.onOpenQuestions?.(parsed.openQuestions)
    if (parsed.readyForWrapup) input.onReadyForWrapUp?.(true)

    let candidate: VirtualTeamId | null = parsed.nextSpeaker
    if (isChair && !candidate && parsed.keepSilent) candidate = input.activeSpecialistId ?? null
    if (candidate && !specialists.some((item) => item.id === candidate)) candidate = null
    if (isChair) {
      lastNextSpeaker = candidate
    } else if (parsed.nextSpeakerExplicit) {
      lastNextSpeaker = parsed.nextSpeaker
    }

    const chairSilent = isChair && parsed.keepSilent && candidate !== null
    let visibleText = parsed.text
    if (!chairSilent && !visibleText) {
      if (isChair) {
        visibleText = "Thanks — let's keep going."
      } else {
        failure = `${member.name} returned an empty reply.`
        input.onTurnState?.(member.id, "idle")
        input.onError?.(failure)
        break
      }
    }

    let entry: HuddleTranscriptEntry | undefined
    if (!chairSilent) {
      entry = {
        id: createId(),
        role: "specialist",
        agentId: member.id,
        speakerName: member.name,
        text: visibleText,
        timestamp: now(),
        status: "complete",
      }
      entries.push(entry)
      input.onEntry?.(entry)
    }

    const defaultActionAgent =
      member.id !== "director" ? member.id : (candidate ?? input.activeSpecialistId ?? undefined)
    const nextActionItems = mergeTurnActionItems(
      actionItems,
      visibleText,
      parsed,
      defaultActionAgent,
      mode,
    )
    if (nextActionItems.length !== actionItems.length) {
      actionItems = nextActionItems
      input.onActionItems?.(actionItems)
    }

    const chainCandidate: VirtualTeamId | null =
      candidate && candidate !== member.id && !visited.has(candidate) && !parsed.readyForWrapup
        ? candidate
        : null
    let prefetched: QueuedTurn | null = null
    if (chainCandidate) {
      const target: VirtualTeamMember | undefined = specialists.find((item) => item.id === chainCandidate)
      if (target) {
        const prompt = buildSpecialistPrompt(target, {
          leadIn: isChair && !chairSilent ? visibleText : undefined,
        })
        const index: number = activeTurn.index + 1
        prefetched = {
          member: target,
          prompt,
          isWrapUp: false,
          index,
          isChair: false,
          handle: launchSpeakerLlm(ctx, {
            member: target,
            prompt,
            isWrapUp: false,
            index,
            streamSpeech: false,
          }),
        }
      }
    }

    if (!chairSilent && input.audioEnabled !== false && input.speakTurn && entry) {
      input.onTurnState?.(member.id, "speaking")
      try {
        await input.speakTurn({
          specialist: member,
          entry,
          text: visibleText,
          isWrapUp: activeTurn.isWrapUp,
          signal: input.signal,
          speechKey: activeTurn.handle.speechKey,
        })
      } catch (error) {
        abortQueued(prefetched)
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
        abortQueued(prefetched)
        input.onTurnState?.(member.id, "spoken")
        cancelled = true
        break
      }
    }
    if (input.signal?.aborted) {
      abortQueued(prefetched)
      cancelled = true
      break
    }
    input.onTurnState?.(member.id, chairSilent ? "idle" : "spoken")
    if (prefetched) {
      current = prefetched
      continue
    }
    current = null
  }

  return finish()
}

export type RunWrapUpPlanInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  agenda?: string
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
  input.onActiveAgent?.(director.id)
  input.onTurnState?.(director.id, "thinking")
  const handle = launchSpeakerLlm(ctx, {
    member: director,
    prompt: buildWrapUpPlanPrompt({
      mode,
      roundType,
      topic: input.topic,
      agenda: input.agenda,
      specialists,
      priorTurns: input.priorTurns,
      discoveredFacts: input.discoveredFacts,
      openQuestions: input.openQuestions,
    }),
    isWrapUp: true,
    index: 0,
  })
  const result = await handle.promise
  if (result.kind === "cancelled" || input.signal?.aborted) {
    input.onTurnState?.(director.id, "idle")
    input.onActiveAgent?.(null)
    return { cancelled: true, entries, actionItems, wrapUpPlan: "" }
  }
  if (result.kind === "error") {
    input.onTurnState?.(director.id, "idle")
    input.onActiveAgent?.(null)
    return { cancelled: false, entries, actionItems, wrapUpPlan: "", error: result.error }
  }
  const parsedDirective = parseChairDirective(result.rawText, specialists)
  const text = parsedDirective.text
  if (!text) {
    input.onTurnState?.(director.id, "idle")
    input.onActiveAgent?.(null)
    return {
      cancelled: false,
      entries,
      actionItems,
      wrapUpPlan: "",
      error: "Meeting chair returned no visible reply.",
    }
  }
  const entry: HuddleTranscriptEntry = {
    id: createId(),
    role: "specialist",
    agentId: director.id,
    speakerName: director.name,
    text,
    timestamp: now(),
    status: "complete",
  }
  entries.push(entry)
  input.onEntry?.(entry)
  actionItems = mergeTurnActionItems(actionItems, text, parsedDirective, undefined, mode)
  if (actionItems.length > 0) input.onActionItems?.(actionItems)
  if (input.audioEnabled !== false && input.speakTurn) {
    input.onTurnState?.(director.id, "speaking")
    try {
      await input.speakTurn({
        specialist: director,
        entry,
        text,
        isWrapUp: true,
        signal: input.signal,
        speechKey: handle.speechKey,
      })
    } catch (error) {
      if (isAbortLike(error, input.signal)) {
        input.onTurnState?.(director.id, "spoken")
        input.onActiveAgent?.(null)
        return { cancelled: true, entries, actionItems, wrapUpPlan: "" }
      }
      input.onTurnState?.(director.id, "idle")
      input.onActiveAgent?.(null)
      return { cancelled: false, entries, actionItems, wrapUpPlan: "", error: errorMessage(error) }
    }
  }
  if (input.signal?.aborted) {
    input.onTurnState?.(director.id, "spoken")
    input.onActiveAgent?.(null)
    return { cancelled: true, entries, actionItems, wrapUpPlan: "" }
  }
  input.onTurnState?.(director.id, "spoken")
  input.onActiveAgent?.(null)
  return { cancelled: false, entries, actionItems, wrapUpPlan: text }
}

export function buildHuddleActionPrompt(item: SpecialistActionItem) {
  const member = getVirtualTeamMember(item.agentId)
  const owner = member ? `${member.name} (${item.agentId})` : item.agentId
  const detail = item.detail && item.detail !== item.title ? ` — ${item.detail}` : ""
  return `Huddle action item for ${owner} [${item.priority}]: ${item.title}${detail}`
}

export type FormatHuddleMinutesInput = {
  mode?: HuddleMode
  roundType?: HuddleRoundType
  topic: string
  agenda?: string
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

function escapeHuddleRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function humanizeHuddleSpecialistIds(value: string): string {
  let text = value
  const members = [...VIRTUAL_TEAM_MEMBERS].sort((a, b) => b.id.length - a.id.length)
  for (const member of members) {
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_-])${escapeHuddleRegex(member.id)}(?![A-Za-z0-9_-])`,
      "gi",
    )
    text = text.replace(pattern, `${member.name} (${member.title})`)
  }
  return text
}

function cleanHuddleMinutesText(value: string | undefined): string {
  if (!value) return ""
  const cleaned = stripHuddleControlDirectives(
    stripWrapUpPlanMarker(stripOpenDocDirectives(value)),
  )
  return humanizeHuddleSpecialistIds(cleaned)
    .replace(/[ \t]{2,}/g, " ")
    .trim()
}

function nearDuplicateActionText(title: string, detail: string): boolean {
  const titleKey = normalizeHuddleTextKey(title)
  const detailKey = normalizeHuddleTextKey(detail)
  if (!detailKey || !titleKey) return true
  if (titleKey === detailKey) return true
  const shorter = titleKey.length <= detailKey.length ? titleKey : detailKey
  const longer = titleKey.length <= detailKey.length ? detailKey : titleKey
  if (shorter.length < 16) return false
  return longer.includes(shorter) && shorter.length / longer.length >= 0.8
}

export function huddleActionItemOwnerLabel(item: SpecialistActionItem): string {
  const member = getVirtualTeamMember(item.agentId)
  if (member) return `${member.name} (${member.title})`
  return cleanHuddleMinutesText(item.specialistName) || "Specialist"
}

export function formatHuddleActionItemText(item: SpecialistActionItem): string {
  const title = cleanHuddleMinutesText(item.title)
  const detail = cleanHuddleMinutesText(item.detail)
  if (!title) return detail
  if (!detail || nearDuplicateActionText(title, detail)) return title
  return `${title} — ${detail}`
}

export function formatHuddleMinutesMarkdown(input: FormatHuddleMinutesInput): string {
  const topic = singleLine(cleanHuddleMinutesText(input.topic), "Team Meeting")
  const agenda = singleLine(cleanHuddleMinutesText(input.agenda ?? ""))
  const participants = input.participants
    .map((id) => {
      const member = getVirtualTeamMember(id)
      return member
        ? `${member.name} (${member.title})`
        : cleanHuddleMinutesText(String(id)) || "Participant"
    })
    .join(", ")
  const facts = dedupeHuddleTextItems((input.discoveredFacts ?? []).map(cleanHuddleMinutesText))
  const openQuestions = dedupeHuddleTextItems((input.openQuestions ?? []).map(cleanHuddleMinutesText))
  const wrapUpPlan = cleanHuddleMinutesText(input.wrapUpPlan ?? "")
  const lines: string[] = [
    `# Team Meeting Minutes — ${topic}`,
    "",
    `- **Meeting Topic:** ${topic}`,
    ...(agenda ? [`- **Brief Agenda / Overview:** ${agenda}`] : []),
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
            ? `${member.name} (${member.title})`
            : cleanHuddleMinutesText(entry.speakerName) || "Specialist"
          : cleanHuddleMinutesText(entry.speakerName) || "You"
      lines.push(
        `### ${formatHuddleTimestamp(entry.timestamp)} — ${speaker}`,
        "",
        cleanHuddleMinutesText(entry.text) || "—",
        "",
      )
    }
  }
  lines.push("## Meeting Summary & Confirmed Facts", "")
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
    const proposedPlan =
      extractWrapUpSection(
        wrapUpPlan,
        /proposed action plan|scoped draft plan|first[- ]?draft plan|next[- ]iteration plan/i,
      ) || wrapUpPlan
    lines.push("## Proposed Action Plan (for Agent Mode)", "", proposedPlan, "")
  }
  const gapMode = input.mode ? isMockAgencyMode(input.mode) : false
  lines.push(gapMode ? "## Prioritized Gap List" : "## Specialist Action Items", "")
  const items = gapMode
    ? sortSpecialistActionItemsByPriority(input.actionItems)
    : [...input.actionItems]
  if (items.length === 0) {
    lines.push(gapMode ? "_No agency gaps recorded._" : "_No action items recorded._")
  } else {
    for (const item of items) {
      lines.push(
        `- **${huddleActionItemOwnerLabel(item)} | ${item.priority}** ${formatHuddleActionItemText(item)}`,
      )
    }
  }
  if (wrapUpPlan) {
    const checkpoints =
      extractWrapUpSection(
        wrapUpPlan,
        /suggested next call checkpoints|follow[- ]?up review call agenda|agenda for follow|next call focus/i,
      ) || "_To be confirmed on the next call._"
    lines.push("", "## Suggested Next Call Checkpoints", "", checkpoints)
  }
  return `${lines.join("\n").trimEnd()}\n`
}

export { parseSpecialistActionItems as parseHuddleSpecialistActionItems }
export type { HuddleRoundType } from "./huddle-state"
