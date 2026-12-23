import type { VirtualTeamId } from "./virtual-team"

export type HuddleDirectiveKey =
  | "NEXT_SPEAKER"
  | "FACT"
  | "OPEN"
  | "DECISION"
  | "ACTION"
  | "READY_FOR_WRAPUP"
  | "KEEP_SILENT"
  | "CHAIR_SPEAK"

const DIRECTIVE_KEYS: readonly HuddleDirectiveKey[] = [
  "NEXT_SPEAKER",
  "FACT",
  "OPEN",
  "DECISION",
  "ACTION",
  "READY_FOR_WRAPUP",
  "KEEP_SILENT",
  "CHAIR_SPEAK",
]

const DIRECTIVE_KEY_PATTERN = DIRECTIVE_KEYS.join("|")
const INLINE_SAFE_KEYS = new Set<HuddleDirectiveKey>([
  "NEXT_SPEAKER",
  "READY_FOR_WRAPUP",
  "KEEP_SILENT",
  "CHAIR_SPEAK",
])

const MARKER_BODY = `(?:[-*•]\\s*)?\\*{0,2}\\s*(${DIRECTIVE_KEY_PATTERN})\\s*\\*{0,2}\\s*:\\s*\\*{0,2}`
const DIRECTIVE_MARKER_RE = new RegExp(`(^|[^A-Za-z0-9_-])(${MARKER_BODY})`, "gi")
const ANY_DIRECTIVE_RE = new RegExp(MARKER_BODY, "gi")

export type ParsedHuddleDirectives = {
  text: string
  nextSpeaker: VirtualTeamId | null
  nextSpeakerExplicit: boolean
  keepSilent: boolean
  readyForWrapup: boolean
  facts: string[]
  openQuestions: string[]
  decisions: string[]
  actions: string[]
}

function cleanValue(raw: string) {
  return raw
    .replace(/\*\*/g, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function findDirectiveStart(line: string): number {
  const re = new RegExp(DIRECTIVE_MARKER_RE.source, "gi")
  let match: RegExpExecArray | null
  while ((match = re.exec(line)) !== null) {
    const prefixChar = match[1] ?? ""
    const markerStart = match.index + prefixChar.length
    const key = match[3]!.toUpperCase() as HuddleDirectiveKey
    const prefix = line.slice(0, markerStart).trimEnd()
    const atLineStart = prefix.trim().length === 0
    const afterSentence = /[.!?;:—–]$/.test(prefix)
    const upper = match[3] === match[3]!.toUpperCase()
    const distinctive = INLINE_SAFE_KEYS.has(key)
    if (atLineStart || afterSentence || upper || distinctive) return markerStart
    if (match[0].length === 0) re.lastIndex++
  }
  return -1
}

function splitDirectiveValues(block: string) {
  const entries: Array<{ key: HuddleDirectiveKey; value: string }> = []
  const re = new RegExp(ANY_DIRECTIVE_RE.source, "gi")
  const matches: Array<{ key: HuddleDirectiveKey; start: number; valueStart: number }> = []
  let match: RegExpExecArray | null
  while ((match = re.exec(block)) !== null) {
    matches.push({
      key: match[1]!.toUpperCase() as HuddleDirectiveKey,
      start: match.index,
      valueStart: re.lastIndex,
    })
    if (match[0].length === 0) re.lastIndex++
  }
  for (let index = 0; index < matches.length; index++) {
    const current = matches[index]!
    const next = matches[index + 1]
    const rawValue = block.slice(current.valueStart, next ? next.start : block.length)
    entries.push({ key: current.key, value: cleanValue(rawValue) })
  }
  return entries
}

export function parseHuddleDirectives(
  rawText: string,
  allowedSpeakers: readonly (VirtualTeamId | string)[] = [],
): ParsedHuddleDirectives {
  const allowed = new Set<string>(allowedSpeakers.map((id) => String(id).toLowerCase()))
  const visibleLines: string[] = []
  const speakers: VirtualTeamId[] = []
  const facts: string[] = []
  const openQuestions: string[] = []
  const decisions: string[] = []
  const actions: string[] = []
  let nextSpeakerExplicit = false
  let readyForWrapup = false
  let keepSilent = false

  for (const line of (rawText ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const markerStart = findDirectiveStart(line)
    if (markerStart < 0) {
      visibleLines.push(line)
      continue
    }
    const prose = line.slice(0, markerStart).trimEnd()
    if (prose.trim()) visibleLines.push(prose)
    const block = line.slice(markerStart)
    for (const entry of splitDirectiveValues(block)) {
      const value = entry.value
      switch (entry.key) {
        case "FACT":
          if (value) facts.push(value)
          break
        case "OPEN":
          if (value) openQuestions.push(value)
          break
        case "DECISION":
          if (value) decisions.push(value)
          break
        case "ACTION":
          if (value) actions.push(value)
          break
        case "READY_FOR_WRAPUP":
          if (/^(true|yes|1)$/i.test(value)) readyForWrapup = true
          break
        case "KEEP_SILENT":
          keepSilent = /^(true|yes|1)$/i.test(value)
          break
        case "CHAIR_SPEAK":
          if (/^(false|no|0)$/i.test(value)) keepSilent = true
          if (/^(true|yes|1)$/i.test(value)) keepSilent = false
          break
        case "NEXT_SPEAKER": {
          nextSpeakerExplicit = true
          const lower = value.toLowerCase()
          if (!value || lower === "none") break
          for (const token of lower.split(/[^a-z0-9-]+/).filter(Boolean)) {
            if (allowed.has(token) && !speakers.includes(token as VirtualTeamId)) {
              speakers.push(token as VirtualTeamId)
            }
          }
          break
        }
      }
    }
  }

  return {
    text: visibleLines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    nextSpeaker: readyForWrapup ? null : (speakers[0] ?? null),
    nextSpeakerExplicit,
    keepSilent,
    readyForWrapup,
    facts,
    openQuestions,
    decisions,
    actions,
  }
}

export function stripHuddleControlDirectives(text: string): string {
  if (!text) return ""
  return parseHuddleDirectives(text).text
}

const DIRECT_ADDRESSEE_VARIANTS: Record<VirtualTeamId, readonly string[]> = {
  director: ["elena", "helena"],
  "sophie-reg": ["sophie", "sofy", "sophia", "so fee"],
  "jenny-md": ["jenny", "jennie"],
  "bob-biostats": ["bob"],
  "marcus-cmc": ["marcus", "markus"],
  "hannah-clinpharm": ["hannah", "hana"],
  "anders-nonclinical": ["anders"],
  "claire-writer": ["claire", "clare"],
  "nadia-qa": ["nadia", "nadya"],
  "victor-redteam": ["victor", "viktor"],
  "ectd-publisher": ["ectd publisher"],
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function namePattern(variant: string) {
  return variant
    .trim()
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((part) => escapeRegExp(part))
    .join("[\\s-]+")
}

export function detectDirectAddressee(
  userMessage: string,
  activeIds: readonly VirtualTeamId[],
): VirtualTeamId | null {
  const text = (userMessage ?? "").trim()
  if (!text) return null
  const active = new Set<VirtualTeamId>(activeIds)
  const matched: VirtualTeamId[] = []
  for (const id of active) {
    const variants = DIRECT_ADDRESSEE_VARIANTS[id]
    if (!variants) continue
    const hit = variants.some((variant) => {
      const pattern = namePattern(variant)
      if (!pattern) return false
      return new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, "i").test(text)
    })
    if (hit) matched.push(id)
  }
  return matched.length === 1 ? matched[0]! : null
}
