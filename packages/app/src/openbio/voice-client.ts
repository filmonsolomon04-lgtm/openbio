import { stripOpenDocDirectives } from "./doc-client"
import { stripHuddleControlDirectives } from "./huddle-directives"

export type VoiceAgent = {
  id: string
  voice: string
  lang: string
  label: string
}

export type VoiceStatus = {
  ok: boolean
  available: boolean
  stt_ready: boolean
  tts_ready: boolean
  tts_engine?: string
  max_upload_bytes: number
  max_speak_chars: number
  voices: VoiceAgent[]
  reason?: string
}

export type VoiceTranscript = {
  ok: boolean
  text: string
  language: string
  duration_sec: number
  elapsed_sec: number
  rtf: number
  segments: Array<{ start: number; end: number; text: string }>
}

export type SpeechChunkOptions = {
  firstMaxChars?: number
  nextMaxChars?: number
  maxTotalChars?: number
}

export type FetchSpeechParams = {
  text: string
  agentId?: string
  voice?: string
  speed?: number
}

const VOICE_API_BASE = "/api/openbio/voice"

export const VOICE_BIOTECH_VOCABULARY =
  "Roche, PEG-IGF-1, PEGylation, E. coli, solubilisation, refolding, purification, PIND, IND, NDA, 505(b)(2), DMD, Testosterone Cypionate, CMC, PK/PD, eCTD, FDA, EMA, Sarcomed AB"

const DEFAULT_VOICE_TEAM_NAMES = [
  "Elena",
  "Sophie",
  "Jenny",
  "Bob",
  "Marcus",
  "Hannah",
  "Anders",
  "Claire",
  "Nadia",
  "Victor",
]

export function buildVoiceTranscriptionPrompt(input?: {
  topic?: string
  agenda?: string
  teamMembers?: readonly string[]
  maxChars?: number
}): string {
  const maxChars = Math.max(200, Math.floor(input?.maxChars ?? 1200))
  const parts = [`Biotech and regulatory vocabulary: ${VOICE_BIOTECH_VOCABULARY}.`]
  const topic = (input?.topic ?? "").replace(/\s+/g, " ").trim()
  if (topic) parts.push(`Meeting topic: ${topic}.`)
  const agenda = (input?.agenda ?? "").replace(/\s+/g, " ").trim()
  if (agenda) parts.push(`Meeting agenda: ${agenda}.`)
  const members = (input?.teamMembers?.length ? input.teamMembers : DEFAULT_VOICE_TEAM_NAMES)
    .map((name) => name.trim())
    .filter(Boolean)
  if (members.length > 0) parts.push(`Active team members: ${[...new Set(members)].join(", ")}.`)
  return parts.join(" ").slice(0, maxChars).trim()
}

const KNOWN_WHISPER_NOISE = new Set([
  "wooo",
  "woo",
  "wooo hoo",
  "thank you",
  "thank you very much",
  "thanks for watching",
  "thanks for watching everyone",
  "bye",
  "bye bye",
  "you",
])
const SHORT_CLIP_NOISE_MAX_SECONDS = 4

export function filterVoiceTranscript(
  rawText: string,
  options?: { durationSec?: number; shortClipMaxSeconds?: number },
): string {
  const text = typeof rawText === "string" ? rawText.trim() : ""
  if (!text) return ""
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!normalized) return ""
  const duration = options?.durationSec
  const maxSeconds = options?.shortClipMaxSeconds ?? SHORT_CLIP_NOISE_MAX_SECONDS
  const shortClip = typeof duration !== "number" || !Number.isFinite(duration) || duration <= maxSeconds
  if (shortClip && KNOWN_WHISPER_NOISE.has(normalized)) return ""
  return text
}
const RECORDER_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
] as const

const SPOKEN_EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\uFE0F\u200D\u20E3]/gu
const NON_LATIN_SCRIPT_SOURCE =
  "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Bopomofo}\\p{Script=Cyrillic}\\p{Script=Arabic}\\p{Script=Hebrew}"
const NON_LATIN_CHAR_RE = new RegExp(`[${NON_LATIN_SCRIPT_SOURCE}]`, "gu")
const NON_LATIN_PAREN_RE = new RegExp(
  `[（(]\\s*[^()（）\n]*[${NON_LATIN_SCRIPT_SOURCE}][^()（）\n]*\\s*[）)]`,
  "gu",
)
const SPOKEN_PREAMBLE_FROM_RE =
  /^from\s+[^()\n]{1,60}\([^()\n]*(?:director|lead|writer|publisher|reviewer|biostatistician|specialist|verifier|affairs|manager|officer|scientist|engineer|team|qa|qc|medical|regulatory|clinical|cmc|nonclinical|pharmacology)[^()\n]*\)[^\n]*$/i
const SPOKEN_PREAMBLE_WORKSPACE_RE = /^workspace note\s*:[^\n]*$/i
const SPOKEN_PREAMBLE_READONLY_RE =
  /^read-only\b[^\n]*(?:nothing was edited|no edits were made|no files were edited|no files were changed)[^\n]*$/i

function isSpokenPreambleLine(line: string): boolean {
  const stripped = line.trim()
  if (!stripped) return false
  return (
    SPOKEN_PREAMBLE_FROM_RE.test(stripped) ||
    SPOKEN_PREAMBLE_WORKSPACE_RE.test(stripped) ||
    SPOKEN_PREAMBLE_READONLY_RE.test(stripped)
  )
}

function stripSpokenPreamble(text: string): string {
  const lines = text.split("\n")
  let index = 0
  while (index < lines.length) {
    const stripped = lines[index]!.trim()
    if (!stripped) {
      index++
      continue
    }
    if (isSpokenPreambleLine(stripped)) {
      index++
      continue
    }
    break
  }
  return lines.slice(index).join("\n").trim()
}

const SPOKEN_DIGIT_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
] as const

function spellDigitSequence(raw: string): string {
  return raw
    .split("")
    .map((char) => {
      const digit = Number(char)
      return Number.isInteger(digit) && digit >= 0 && digit <= 9 ? SPOKEN_DIGIT_WORDS[digit]! : char
    })
    .join(" ")
}

export function spellDigitsGrouped(raw: string): string {
  const value = raw.trim()
  if (!value) return ""
  if (value.includes("-")) {
    return value
      .split("-")
      .filter((segment) => segment.length > 0)
      .map((segment) =>
        /^\d+$/.test(segment) ? spellDigitSequence(segment) : segment,
      )
      .join(", ")
  }
  if (!/^\d+$/.test(value)) return value
  if (value.length <= 5) return spellDigitSequence(value)
  const groupCount = Math.ceil(value.length / 4)
  const baseSize = Math.floor(value.length / groupCount)
  const remainder = value.length % groupCount
  const groups: string[] = []
  let index = 0
  for (let group = 0; group < groupCount; group++) {
    const size = baseSize + (group < remainder ? 1 : 0)
    groups.push(value.slice(index, index + size))
    index += size
  }
  return groups.map((segment) => spellDigitSequence(segment)).join(", ")
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

const SPEECH_ACRONYMS: Record<string, string> = {
  PIND: "P I N D",
  ANDA: "A N D A",
  NDA: "N D A",
  BLA: "B L A",
  IND: "I N D",
  ODD: "O D D",
  DMD: "D M D",
  CMC: "C M C",
  CSR: "C S R",
  WRO: "W R O",
  eCTD: "e C T D",
  OPQ: "O P Q",
  OCP: "O C P",
  BIMO: "B I M O",
  SAP: "S A P",
  DGE: "D G E",
  DN1: "D N one",
  FDA: "F D A",
  EMA: "E M A",
  MD: "M D",
  NCT: "N C T",
  DMF: "D M F",
  IDE: "I D E",
  PMA: "P M A",
  ID: "I D",
}

const SPEECH_ACRONYM_KEYS = Object.keys(SPEECH_ACRONYMS).sort((a, b) => b.length - a.length)

function normalizeIdentifierCodes(input: string): string {
  const pattern =
    /\b(Reference ID|Ref ID|Pre-IND|EudraCT|Protocol|Study|ANDA|PIND|NDA|BLA|IND|ODD|DMF|IDE|PMA|NCT|EU CT)([\s#-]*)([0-9][0-9-]*[0-9]|[0-9]{4,})/gi
  return input.replace(pattern, (match, prefix: string, separator: string, code: string) => {
    const digitCount = code.replace(/[^0-9]/g, "").length
    if (digitCount < 4) return match
    return `${prefix}, ${spellDigitsGrouped(code)}`
  })
}

const SPOKEN_FILE_EXTENSIONS =
  "pdf|md|markdown|json|csv|docx?|txt|xlsx?|xml|ya?ml"
const SPOKEN_PARENTHETICAL_FILE_RE = new RegExp(
  `\\(\\s*[^()\\n]*?\\.(?:${SPOKEN_FILE_EXTENSIONS})\\s*\\)`,
  "gi",
)
const SPOKEN_STANDALONE_FILE_RE = new RegExp(
  `(^|[\\s(\"'\\[])((?:[A-Za-z0-9._-]+\\/)*[A-Za-z0-9._-]+\\.(?:${SPOKEN_FILE_EXTENSIONS}))(?=$|[\\s)\"'.,;:!?\\]])`,
  "gi",
)

export function normalizeBiotechSpeechText(text: string): string {
  if (!text) return ""
  let value = stripHuddleControlDirectives(text)
    .replace(/\[\[\s*OPEN_DOC\s*:[^\]\r\n]*?\]\]/gi, " ")
    .replace(/\[\s*\[\s*READY_FOR_AGENT\s*\]\s*\]/gi, " ")
    .replace(/\[\s*\[\s*OPEN_AUDIT\s*\]\s*\]/gi, " ")
    .replace(/\[\s*\[\s*WRAP_UP_PLAN\s*\]\s*\]/gi, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/`/g, "")
    .replace(/\bNo\.\s*(?=[0-9A-Z])/gi, "number ")

  // Speech-only: drop non-Latin parenthetical glosses and any stray non-Latin script characters.
  value = value.replace(NON_LATIN_PAREN_RE, " ").replace(NON_LATIN_CHAR_RE, " ")

  // Strip parenthetical filenames/paths completely, then speak standalone filenames as plain words.
  value = value.replace(SPOKEN_PARENTHETICAL_FILE_RE, " ")
  value = value.replace(SPOKEN_STANDALONE_FILE_RE, (match, prefix: string, filePath: string) => {
    const basename = filePath.split("/").pop() ?? filePath
    const withoutExtension = basename.replace(/\.[A-Za-z0-9]+$/, "")
    const spoken = withoutExtension.replace(/[_-]+/g, " ").replace(/\.+/g, " ").replace(/\s+/g, " ").trim()
    return `${prefix}${spoken}`
  })

  // Regulatory pathways and citations.
  value = value.replace(/505\s*\(\s*b\s*\)\s*\(\s*2\s*\)/gi, "five oh five b two")
  value = value.replace(/351\s*\(\s*a\s*\)/gi, "three fifty-one a")
  value = value.replace(/351\s*\(\s*k\s*\)/gi, "three fifty-one k")
  value = value.replace(/\b21\s+CFR\b/gi, "21 C F R")

  // Regulatory / study identifier prefixes: speak the following code digit-by-digit.
  value = normalizeIdentifierCodes(value)

  // Units first so their slashes never become "slash" or generic "and".
  value = value.replace(/(?<![A-Za-z])mg\s*\/\s*mL(?![A-Za-z])/g, "milligrams per milliliter")
  value = value.replace(/(?<![A-Za-z])mcg\s*\/\s*mL(?![A-Za-z])/g, "micrograms per milliliter")
  value = value.replace(/(?<![A-Za-z])[µμu]g\s*\/\s*mL(?![A-Za-z])/g, "micrograms per milliliter")
  value = value.replace(/(?<![A-Za-z])ng\s*\/\s*mL(?![A-Za-z])/g, "nanograms per milliliter")
  value = value.replace(/(?<![A-Za-z])mg\s*\/\s*kg(?![A-Za-z])/g, "milligrams per kilogram")
  value = value.replace(/(?<![A-Za-z])nmol\s*\/\s*L(?![A-Za-z])/g, "nanomoles per liter")
  value = value.replace(/(?<![A-Za-z])IU\s*\/\s*mL(?![A-Za-z])/g, "international units per milliliter")

  // Common regulatory slash pairs.
  value = value.replace(/\bQA\s*\/\s*QC\b/gi, "Q A and Q C")
  value = value.replace(/\bFDA\s*\/\s*EMA\b/gi, "F D A and E M A")
  value = value.replace(/\bPK\s*\/\s*PD\b/gi, "P K P D")
  value = value.replace(/\bNonclinical\s*\/\s*Pharm-Tox\b/gi, "Nonclinical and Pharm Tox")
  value = value.replace(/\bClinical\s*\/\s*Medical\b/gi, "Clinical and Medical")
  value = value.replace(/\bRed Team\s*\/\s*Mock FDA\b/gi, "Red Team and Mock F D A")
  value = value.replace(/\bType B\s*\/\s*(?:Type\s+)?C\b/gi, "Type B or Type C")
  value = value.replace(/\bpre-?approval\s*\/\s*post-?approval\b/gi, (match) =>
    match.replace(/\s*\/\s*/g, " and "),
  )
  value = value.replace(/\band\s*\/\s*or\b/gi, (match) => match.replace(/\s*\/\s*/g, " "))
  value = value.replace(/\byes\s*\/\s*no\b/gi, (match) => match.replace(/\s*\/\s*/g, " or "))

  // Numeric fractions.
  value = value.replace(/(\d)\s*\/\s*(\d)/g, "$1 of $2")

  // Clean file paths before generic slash handling so folders/files never read punctuation literally.
  value = value.replace(
    /\b[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.(?:pdf|md|markdown|json|txt|tex|csv|docx?|xlsx?)\b/gi,
    (match) => match.replace(/[\/_.]+/g, " ").replace(/\s+/g, " ").trim(),
  )

  // Strip trailing slashes on folder names before generic word/slash handling.
  value = value.replace(/([A-Za-z0-9._-])\/(?=\s*$|[.,;:!?)])/g, "$1")
  value = value.replace(
    /([A-Za-z0-9._-])\/(?=\s+(?:and|or|folder|directory|path|to|in|for|with)\b)/gi,
    "$1",
  )

  // General word / word slashes become "and" (including chained pairs).
  const wordSlashPattern = /([A-Za-z0-9][A-Za-z0-9.-]*)\s*\/\s*([A-Za-z0-9][A-Za-z0-9.-]*)/g
  for (let pass = 0; pass < 5; pass++) {
    const next = value.replace(wordSlashPattern, "$1 and $2")
    if (next === value) break
    value = next
  }

  // No slash, underscore, or backtick should ever reach the speech engine.
  value = value.replace(/\//g, " ").replace(/_/g, " ")

  // Acronyms (Pre-IND first, then longest whole-word uppercase acronyms).
  value = value.replace(/\b(Pre|pre|PRE)-IND\b/g, (_match, prefix: string) => `${prefix} I N D`)
  for (const key of SPEECH_ACRONYM_KEYS) {
    value = value.replace(new RegExp(`\\b${escapeRegex(key)}\\b`, "g"), SPEECH_ACRONYMS[key]!)
  }

  // Tidy punctuation and spacing for natural TTS pauses.
  value = value
    .replace(/\(\s*\)/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/([,;:])(?=\S)/g, "$1 ")
    .replace(/,\s*,+/g, ",")
    .replace(/\s+/g, " ")
    .trim()
  return value
}

export function cleanTextForSpeech(markdown: string): string {
  if (!markdown) return ""
  let text = stripHuddleControlDirectives(stripOpenDocDirectives(markdown)).replace(/\r\n?/g, "\n")

  // Fenced code blocks are not useful spoken text; skip them cleanly.
  text = text.replace(/```[\s\S]*?```/g, " ")
  text = text.replace(/`([^`]*)`/g, "$1")

  // Images/links keep their visible label; bare URLs are dropped.
  text = text.replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
  text = text.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
  text = text.replace(/<https?:\/\/[^>]+>/gi, " ")
  text = text.replace(/https?:\/\/[^\s<>()]+/gi, " ")
  text = text.replace(/\bwww\.[^\s<>()]+/gi, " ")

  // HTML tags and common entities.
  text = text.replace(/<[^>]+>/g, " ")
  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, " and ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")

  // Block Markdown markers.
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, "")
  text = text.replace(/^\s{0,3}>\s?/gm, "")
  text = text.replace(/^\s*([-*_]\s*){3,}$/gm, " ")
  text = text.replace(/^\s*[-*+]\s+/gm, "")
  text = text.replace(/^\s*\d+[.)]\s+/gm, "")

  // Inline emphasis and strikethrough markers (keep the words).
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1")
  text = text.replace(/__([^_]+)__/g, "$1")
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
  text = text.replace(/(^|[^_\w])_([^_\n]+)_(?![\w_])/g, "$1$2")
  text = text.replace(/~~([^~]+)~~/g, "$1")

  // Markdown tables and stray decoration.
  text = text.replace(/\|/g, ", ")
  text = text.replace(/[*#`~]+/g, " ")

  // Strip decor/warning emojis and leading metadata boilerplate before flattening lines.
  text = text.replace(SPOKEN_EMOJI_RE, " ")
  text = stripSpokenPreamble(text)

  // Speech-only biotech normalization; written message text is never modified.
  text = normalizeBiotechSpeechText(text)

  // Collapse excess whitespace and spacing around punctuation into spoken prose.
  text = text.replace(/[ \t]+/g, " ")
  text = text.replace(/ *\n+ */g, " ")
  text = text.replace(/\s+([,.;:!?])/g, "$1")
  text = text.replace(/([,;:])(?=\S)/g, "$1 ")
  text = text.replace(/^[\s.,;:]+/, "")
  text = text.replace(/\s{2,}/g, " ").trim()
  return text
}

const SPEECH_ABBREVIATIONS = new Set([
  "e.g",
  "i.e",
  "vs",
  "dr",
  "mr",
  "mrs",
  "ms",
  "prof",
  "no",
  "fig",
  "eq",
  "approx",
  "st",
  "u.s",
  "u.k",
  "jr",
  "sr",
  "inc",
  "ltd",
  "etc",
  "sec",
  "ref",
  "vol",
  "corp",
  "co",
  "u.s.a",
  "m.d",
  "ph.d",
  "b.s",
  "m.s",
])

function isAbbreviationBeforePeriod(before: string) {
  if (/\bet\s+al$/i.test(before)) return true
  const token = before.match(/([A-Za-z][A-Za-z.]*)$/)?.[1]
  if (!token) return false
  if (token.length === 1 && token === token.toUpperCase()) return true
  if (/^[A-Z](?:\.[A-Z])+$/.test(token)) return true
  return SPEECH_ABBREVIATIONS.has(token.toLowerCase())
}

function splitSentences(text: string): string[] {
  const sentences: string[] = []
  let start = 0
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char !== "." && char !== "!" && char !== "?") {
      index++
      continue
    }
    let end = index + 1
    while (end < text.length && /[.!?]/.test(text[end]!)) end++
    while (end < text.length && /["')\]]/.test(text[end]!)) end++
    const next = text[end]
    const atBoundary = end >= text.length || /\s/.test(next!)
    const abbreviation = char === "." && isAbbreviationBeforePeriod(text.slice(start, index))
    if (atBoundary && !abbreviation) {
      const sentence = text.slice(start, end).trim()
      if (sentence) sentences.push(sentence)
      start = end
      index = end
      continue
    }
    index = end
  }
  const tail = text.slice(start).trim()
  if (tail) sentences.push(tail)
  return sentences
}

export function splitCompletedSpeechSentences(text: string): {
  sentences: string[]
  remainder: string
} {
  const normalized = (text ?? "").replace(/\r\n?/g, "\n")
  const sentences: string[] = []
  let start = 0
  let index = 0
  while (index < normalized.length) {
    const char = normalized[index]
    if (char !== "." && char !== "!" && char !== "?") {
      index++
      continue
    }
    let end = index + 1
    while (end < normalized.length && /[.!?]/.test(normalized[end]!)) end++
    while (end < normalized.length && /["')\]]/.test(normalized[end]!)) end++
    const next = normalized[end]
    const hasBoundary =
      end >= normalized.length || (next !== undefined && /\s/.test(next))
    const abbreviation = char === "." && isAbbreviationBeforePeriod(normalized.slice(start, index))
    if (hasBoundary && !abbreviation) {
      const sentence = normalized.slice(start, end).trim()
      if (sentence) sentences.push(sentence)
      start = end
      index = end
      continue
    }
    index = end
  }
  return { sentences, remainder: normalized.slice(start).trim() }
}

function findSplitIndex(text: string, limit: number): number {
  const window = text.slice(0, Math.min(text.length, Math.max(1, limit) + 1))
  const minCut = Math.max(1, Math.floor(limit * 0.4))
  let best = -1
  for (const separator of [", ", "; ", ": ", " \u2014 ", " \u2013 ", " - "]) {
    const found = window.lastIndexOf(separator)
    if (found >= minCut) best = Math.max(best, found + separator.length)
  }
  if (best < 0) {
    const space = window.lastIndexOf(" ")
    if (space >= minCut) best = space + 1
  }
  if (best < 0) best = Math.min(text.length, Math.max(1, limit))
  if (best <= 0) best = Math.min(text.length, Math.max(1, limit))
  return Math.min(best, text.length)
}

export function splitSpeechChunks(text: string, opts: SpeechChunkOptions = {}): string[] {
  const firstMaxChars = Math.max(1, Math.floor(opts.firstMaxChars ?? 180))
  const nextMaxChars = Math.max(1, Math.floor(opts.nextMaxChars ?? 320))
  const maxTotalChars = Math.max(1, Math.floor(opts.maxTotalChars ?? 4000))

  let capped = text.replace(/\s+/g, " ").trim()
  if (!capped) return []
  if (capped.length > maxTotalChars) {
    const slice = capped.slice(0, maxTotalChars)
    const sentenceEnd = Math.max(
      slice.lastIndexOf(". "),
      slice.lastIndexOf("! "),
      slice.lastIndexOf("? "),
    )
    if (sentenceEnd >= Math.floor(maxTotalChars * 0.4)) {
      capped = slice.slice(0, sentenceEnd + 1).trimEnd()
    } else {
      const lastSpace = slice.lastIndexOf(" ")
      capped = (lastSpace >= Math.floor(maxTotalChars * 0.6) ? slice.slice(0, lastSpace) : slice).trimEnd()
    }
  }
  if (!capped) return []

  const sentences = splitSentences(capped)
  if (sentences.length === 0) return []

  const chunks: string[] = []
  const firstSentence = sentences.shift()!
  if (firstSentence.length <= firstMaxChars) {
    chunks.push(firstSentence)
  } else {
    const cut = findSplitIndex(firstSentence, firstMaxChars)
    const head = firstSentence.slice(0, cut).trim()
    if (head) chunks.push(head)
    const remainder = firstSentence.slice(cut).trim()
    if (remainder) sentences.unshift(remainder)
  }

  let current = ""
  const flush = () => {
    const value = current.trim()
    if (value) chunks.push(value)
    current = ""
  }

  for (const sentence of sentences) {
    if (sentence.length > nextMaxChars) {
      flush()
      let rest = sentence
      while (rest.length > nextMaxChars) {
        const cut = findSplitIndex(rest, nextMaxChars)
        const piece = rest.slice(0, cut).trim()
        if (piece) chunks.push(piece)
        rest = rest.slice(cut).trim()
      }
      if (rest) current = rest
      continue
    }
    const candidate = current ? `${current} ${sentence}` : sentence
    if (candidate.length <= nextMaxChars) {
      current = candidate
    } else {
      flush()
      current = sentence
    }
  }
  flush()
  return chunks
}

export function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined
  }
  for (const type of RECORDER_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(type)) return type
  }
  return undefined
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown }
    if (body && typeof body.error === "string" && body.error) return body.error
  } catch {
    // Ignore non-JSON error bodies.
  }
  return `Voice request failed (HTTP ${response.status})`
}

export async function fetchVoiceStatus(signal?: AbortSignal): Promise<VoiceStatus> {
  const response = await fetch(`${VOICE_API_BASE}/status`, {
    method: "GET",
    credentials: "same-origin",
    signal,
  })
  if (!response.ok) throw new Error(await readErrorMessage(response))
  return (await response.json()) as VoiceStatus
}

export async function transcribeAudioBlob(
  blob: Blob,
  filename?: string,
  signal?: AbortSignal,
  options?: { prompt?: string },
): Promise<VoiceTranscript> {
  const form = new FormData()
  if (filename) form.append("file", blob, filename)
  else form.append("file", blob)
  const prompt = options?.prompt?.trim()
  if (prompt) form.append("prompt", prompt)
  const response = await fetch(`${VOICE_API_BASE}/transcribe`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "X-OpenBio-Voice": "1" },
    body: form,
    signal,
  })
  if (!response.ok) throw new Error(await readErrorMessage(response))
  const data = (await response.json()) as VoiceTranscript
  if (data && typeof data === "object") {
    return {
      ...data,
      text: filterVoiceTranscript(data.text ?? "", { durationSec: data.duration_sec }),
    }
  }
  return data
}

export async function fetchSpeechAudio(params: FetchSpeechParams, signal?: AbortSignal): Promise<Blob> {
  const body: Record<string, unknown> = { text: params.text }
  if (params.agentId !== undefined) body.agentId = params.agentId
  if (params.voice !== undefined) body.voice = params.voice
  if (params.speed !== undefined) body.speed = params.speed
  const response = await fetch(`${VOICE_API_BASE}/speak`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-OpenBio-Voice": "1",
    },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) throw new Error(await readErrorMessage(response))
  return await response.blob()
}
