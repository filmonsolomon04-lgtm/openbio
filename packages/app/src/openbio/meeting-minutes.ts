import {
  getVirtualTeamMember,
  isVirtualTeamId,
  VIRTUAL_TEAM_MEMBERS,
  type VirtualTeamId,
} from "./virtual-team"

export const MEETING_RECORDING_MARKER = "[OpenBio Meeting Recording]"
export const MEETING_TRANSCRIPT_START = "[Meeting Transcript]"
export const MEETING_TRANSCRIPT_END = "[/Meeting Transcript]"
export const MEETING_TRANSCRIPT_LIMIT = 60000
export const SPECIALIST_ACTION_PRIORITIES = ["High", "Medium", "Low"] as const

export type SpecialistActionPriority = (typeof SPECIALIST_ACTION_PRIORITIES)[number]

export type BuildMeetingMinutesPromptInput = {
  title: string
  filename: string
  durationSec: number
  transcript: string
  includeTimestamps: boolean
}

export type ParsedMeetingRecordingMessage = {
  title: string
  filename: string
  duration: string
  includeTimestamps: boolean
  transcript: string
}

export type SpecialistActionItem = {
  id: string
  agentId: VirtualTeamId
  specialistName: string
  priority: SpecialistActionPriority
  title: string
  detail: string
  suggestedPrompt: string
}

export type TranscriptSegment = {
  start: number
  end: number
  text: string
}

const VALID_AGENT_IDS = VIRTUAL_TEAM_MEMBERS.map((member) => member.id)

export function formatMeetingDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const minutes = Math.floor(total / 60)
  const remainder = total % 60
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
}

function cleanHeaderValue(value: string, fallback: string) {
  const cleaned = value.replace(/\s+/g, " ").trim()
  return cleaned || fallback
}

function limitTranscript(transcript: string) {
  const normalized = transcript.replace(/\r\n?/g, "\n").trim()
  if (normalized.length <= MEETING_TRANSCRIPT_LIMIT) return normalized
  const slice = normalized.slice(0, MEETING_TRANSCRIPT_LIMIT)
  const lineBreak = slice.lastIndexOf("\n")
  const space = slice.lastIndexOf(" ")
  const boundary = lineBreak >= MEETING_TRANSCRIPT_LIMIT * 0.6 ? lineBreak : space
  const body = (boundary >= MEETING_TRANSCRIPT_LIMIT * 0.6 ? slice.slice(0, boundary) : slice).trimEnd()
  return `${body}\n\n[Transcript truncated: showing first ${body.length} of ${normalized.length} characters]`
}

export function buildMeetingMinutesPrompt(input: BuildMeetingMinutesPromptInput): string {
  const title = cleanHeaderValue(input.title, "Meeting Recording")
  const filename = cleanHeaderValue(input.filename, "meeting-recording")
  const duration = formatMeetingDuration(input.durationSec)
  const transcript = limitTranscript(input.transcript)

  return [
    MEETING_RECORDING_MARKER,
    `Title: ${title}`,
    `Source: ${filename}`,
    `Duration: ${duration}`,
    `Timestamps: ${input.includeTimestamps ? "included" : "not included"}`,
    "",
    "You are Elena (director), Project Director. Review this meeting transcript in read-only Plan mode for human approval. Do not edit files, run commands, or claim to be a licensed human signatory.",
    "",
    "Produce Meeting Minutes in Markdown with exactly these sections:",
    "1. Executive Summary — 3–5 concise bullets.",
    "2. Key Decisions & Open Questions — capture decisions made and unresolved questions.",
    "3. Specialist Action Items — list concrete follow-ups as single-line bullets in this exact format:",
    "   - **[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task / suggested prompt for this specialist>",
    "",
    "Rules for Specialist Action Items:",
    `- Use only valid OpenBio Virtual Team IDs: ${VALID_AGENT_IDS.join(", ")}.`,
    "- Every bullet must start with one valid ID and a priority of High, Medium, or Low.",
    "- Write a specific, actionable prompt for the named specialist after the em dash.",
    "- Omit an action item rather than inventing an owner when no specialist is implied.",
    "",
    MEETING_TRANSCRIPT_START,
    transcript || "(no transcript text provided)",
    MEETING_TRANSCRIPT_END,
  ].join("\n")
}

export function parseMeetingRecordingMessage(rawText: string): ParsedMeetingRecordingMessage | null {
  if (!rawText) return null
  const marker = rawText.match(/(?:^|\n)\s*\[OpenBio Meeting Recording\]/)
  if (!marker || marker.index === undefined) return null

  const section = rawText.slice(marker.index + marker[0].lastIndexOf(MEETING_RECORDING_MARKER))
  const title = section.match(/^Title:\s*(.+)$/m)?.[1]?.trim() || "Meeting Recording"
  const filename = section.match(/^Source:\s*(.+)$/m)?.[1]?.trim() || ""
  const duration = section.match(/^Duration:\s*(.+)$/m)?.[1]?.trim() || ""
  const timestampsRaw = section.match(/^Timestamps:\s*(.+)$/m)?.[1]?.trim() ?? ""
  const includeTimestamps = timestampsRaw.toLowerCase().startsWith("included")

  const transcriptStart = section.indexOf(MEETING_TRANSCRIPT_START)
  const transcriptEnd = section.indexOf(MEETING_TRANSCRIPT_END, transcriptStart + MEETING_TRANSCRIPT_START.length)
  let transcript = ""
  if (transcriptStart >= 0 && transcriptEnd > transcriptStart) {
    transcript = section
      .slice(transcriptStart + MEETING_TRANSCRIPT_START.length, transcriptEnd)
      .replace(/^\r?\n/, "")
      .replace(/\r?\n$/, "")
      .trim()
  }

  return { title, filename, duration, includeTimestamps, transcript }
}

export function formatTranscriptWithTimestamps(segments: readonly TranscriptSegment[]): string {
  return segments
    .filter((segment) => segment.text.trim().length > 0)
    .map((segment) => {
      const seconds = Math.max(0, Math.floor(Number.isFinite(segment.start) ? segment.start : 0))
      const minutes = Math.floor(seconds / 60)
      const remainder = seconds % 60
      return `[${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}] ${segment.text.trim()}`
    })
    .join("\n")
}

function normalizePriority(value: string | undefined): SpecialistActionPriority {
  const lower = (value || "").toLowerCase()
  if (lower === "high") return "High"
  if (lower === "low") return "Low"
  return "Medium"
}

function cleanInlineMarkdown(value: string) {
  return value
    .replace(/\*\*|__/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function splitTitleAndDetail(raw: string) {
  const text = raw.trim()
  const dash = text.match(/\s+(?:—|–|-)\s+/)
  const colon = text.match(/:\s+/)
  const separator = dash ?? colon
  if (separator && separator.index !== undefined && separator.index > 0) {
    return {
      title: cleanInlineMarkdown(text.slice(0, separator.index)),
      detail: cleanInlineMarkdown(text.slice(separator.index + separator[0].length)),
    }
  }
  const title = cleanInlineMarkdown(text)
  return { title, detail: title }
}

type AliasEntry = { alias: string; agentId: VirtualTeamId }

const ALIASES: AliasEntry[] = (() => {
  const entries: AliasEntry[] = []
  const seen = new Set<string>()
  const add = (alias: string, agentId: VirtualTeamId) => {
    const trimmed = alias.trim()
    if (!trimmed) return
    const key = `${trimmed.toLowerCase()}\u0000${agentId}`
    if (seen.has(key)) return
    seen.add(key)
    entries.push({ alias: trimmed, agentId })
  }
  for (const member of VIRTUAL_TEAM_MEMBERS) {
    add(member.id, member.id)
    add(member.name, member.id)
    add(member.shortName, member.id)
    const first = member.name.split(",")[0]?.trim()
    if (first) add(first, member.id)
  }
  return entries.sort((a, b) => b.alias.length - a.alias.length)
})()

const PRIMARY_ACTION_RE =
  /^\*{0,2}\[\s*([A-Za-z0-9_-]+)\s*\|\s*(High|Medium|Low)\s*\]\s*\*{0,2}\s*(.*)$/i
const BULLET_RE = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/

function parsePrimaryAction(raw: string) {
  const match = raw.match(PRIMARY_ACTION_RE)
  if (!match) return null
  const agentId = match[1]!.toLowerCase()
  const rest = match[3]!.replace(/^[\s:—–-]+/, "").trim()
  if (!isVirtualTeamId(agentId)) return { invalid: true as const }
  if (!rest) return { invalid: true as const }

  const { title, detail } = splitTitleAndDetail(rest)
  if (!title) return { invalid: true as const }
  const member = getVirtualTeamMember(agentId)!
  return {
    invalid: false as const,
    agentId,
    specialistName: member.name,
    priority: normalizePriority(match[2]),
    title,
    detail: detail || title,
  }
}

function parseFallbackAction(raw: string) {
  let text = raw.trim()
  if (!text) return null
  let priority: SpecialistActionPriority | undefined

  const leadingPriority = text.match(
    /^\*{0,2}\s*(?:[\[(]\s*(High|Medium|Low)\s*[\])]|(High|Medium|Low)\s*[|:—–-])\s*\*{0,2}\s*(.*)$/i,
  )
  if (leadingPriority) {
    priority = normalizePriority(leadingPriority[1] ?? leadingPriority[2])
    text = leadingPriority[3]!.trim()
  }

  text = text.replace(/^\*+/, "").trim()
  if (!text) return null

  const lower = text.toLowerCase()
  const alias = ALIASES.find((entry) => {
    if (!lower.startsWith(entry.alias.toLowerCase())) return false
    const next = text[entry.alias.length] ?? ""
    return !/[A-Za-z0-9_-]/.test(next)
  })
  if (!alias) return null

  const rawTail = text.slice(alias.alias.length)
  const hadDelimiter =
    /^\s*(?:\*\*|\*|\[|\(|\||:|—|–|-)/.test(rawTail) || /^\s*(High|Medium|Low)\b/i.test(rawTail)
  if (!hadDelimiter) return null

  let tail = rawTail
  let progress = true
  while (progress) {
    progress = false
    const before = tail
    tail = tail.replace(/^\s*[*_]+\s*/, "").trimStart()

    const bracketed = tail.match(/^[\[(]\s*([^)\]]+?)\s*[\])]\s*/)
    if (bracketed) {
      const token = bracketed[1]!.trim()
      if (/^(High|Medium|Low)$/i.test(token)) priority = normalizePriority(token)
      else if (isVirtualTeamId(token.toLowerCase())) {
        // The primary alias already identifies the owner; a matching ID confirms it.
      }
      tail = tail.slice(bracketed[0].length)
      if (tail !== before) progress = true
      continue
    }

    const leadingSeparator = tail.match(/^[|:—–,-]+\s*/)
    if (leadingSeparator) {
      tail = tail.slice(leadingSeparator[0].length)
      if (tail !== before) progress = true
      continue
    }

    const leadingWordPriority = tail.match(/^(High|Medium|Low)\b\s*(?:[|:—–,-]+\s*|\s+)/i)
    if (leadingWordPriority) {
      priority = normalizePriority(leadingWordPriority[1])
      tail = tail.slice(leadingWordPriority[0].length)
      if (tail !== before) progress = true
      continue
    }
  }

  tail = tail.replace(/^\*+/, "").replace(/^\s+/, "").trim()
  if (!tail) return null
  const { title, detail } = splitTitleAndDetail(tail)
  if (!title) return null

  const member = getVirtualTeamMember(alias.agentId)!
  return {
    invalid: false as const,
    agentId: alias.agentId,
    specialistName: member.name,
    priority: priority ?? "Medium",
    title,
    detail: detail || title,
  }
}

export function parseSpecialistActionItems(markdown: string): SpecialistActionItem[] {
  if (!markdown) return []
  const results: SpecialistActionItem[] = []
  const seen = new Set<string>()

  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const bullet = line.match(BULLET_RE)
    if (!bullet) continue
    const raw = bullet[1]!.trim()
    if (!raw) continue

    const primary = parsePrimaryAction(raw)
    let parsed: Exclude<ReturnType<typeof parsePrimaryAction>, { invalid: true } | null> | null = null
    if (primary) {
      if (primary.invalid) continue
      parsed = primary
    } else {
      const fallback = parseFallbackAction(raw)
      if (!fallback || fallback.invalid) continue
      parsed = fallback
    }
    if (!parsed) continue

    const key = `${parsed.agentId}\u0000${parsed.title.toLowerCase()}\u0000${parsed.detail.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)

    results.push({
      id: `action-${results.length + 1}`,
      agentId: parsed.agentId,
      specialistName: parsed.specialistName,
      priority: parsed.priority,
      title: parsed.title,
      detail: parsed.detail,
      suggestedPrompt: parsed.detail || parsed.title,
    })
  }

  return results
}

export function formatActionItemBriefPrompt(item: SpecialistActionItem): string {
  return (item.suggestedPrompt || item.detail || item.title).trim()
}

export function formatActionItemAgentPrompt(item: SpecialistActionItem): string {
  const agent = getVirtualTeamMember(item.agentId)
  const owner = agent ? `${agent.name} · ${agent.title}` : item.agentId
  const detail = item.detail && item.detail !== item.title ? `\n\n${item.detail}` : ""
  return `[${owner} | ${item.priority}] ${item.title}${detail}`
}
