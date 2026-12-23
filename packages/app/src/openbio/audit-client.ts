import { parseDocContextMessage, stripOpenDocDirectives } from "./doc-client"
export { OPEN_AUDIT_MARKER, hasOpenAuditMarker, stripOpenAuditMarker } from "./doc-client"
import { parseVirtualTeamConsultMessage, VIRTUAL_TEAM_MEMBERS } from "./virtual-team"

export type AuditChangeStatus = "created" | "modified" | "deleted" | "regenerated"

export type AuditChangeRecord = {
  path: string
  status: AuditChangeStatus
  beforeSha256: string
  afterSha256: string
  additions: number
  deletions: number
  diff?: string
  sizeBytes?: number
}

export type AuditEntry = {
  sequence: number
  id: string
  timestampUtc: string
  projectDirectory: string
  sessionId: string
  messageId: string
  turnId?: string
  approvedBy: string
  executedBy: string
  reviewedBy: string[]
  reasonForChange: string
  changes: AuditChangeRecord[]
  prevEntryHash: string
  entryHash: string
}

export type AuditIntegrity = {
  valid: boolean
  checkedCount: number
  brokenAtSequence?: number
  reason?: string
}

export type AuditListResponse = {
  directory: string
  entries: AuditEntry[]
  integrity: AuditIntegrity
}

export type AuditRecordChangePayload = {
  file: string
  status?: AuditChangeStatus | "added"
  before?: string
  after?: string
  additions?: number
  deletions?: number
  diff?: string
}

export type AuditRecordPayload = {
  directory: string
  sessionId: string
  messageId: string
  turnId?: string
  approvedBy?: string
  executedBy?: string
  reviewedBy?: string[]
  reasonForChange: string
  changes: AuditRecordChangePayload[]
  turnStartedAtMs?: number
}

export type AuditRecordResponse = {
  recorded: boolean
  duplicate?: boolean
  skipped?: boolean
  reason?: string
  entry?: AuditEntry
  integrity: AuditIntegrity
}

export type AuditSnapshotResponse = {
  ok: boolean
  directory: string
  sessionId: string
  turnId: string
  files: number
  capturedAtUtc: string
}

export class AuditApiError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "AuditApiError"
    this.status = status
    this.code = code
  }
}

const AUDIT_API_PATH = "/api/openbio/audit"
const AUDIT_HEADERS = { "X-OpenBio-Audit": "1" } as const

function auditOrigin() {
  if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
    return window.location.origin
  }
  return ""
}

export function auditApiUrl(path: string, params?: Record<string, string>): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {})) search.set(key, value)
  const query = search.toString()
  const relative = `${AUDIT_API_PATH}${normalizedPath}${query ? `?${query}` : ""}`
  const origin = auditOrigin()
  return origin ? new URL(relative, origin).toString() : relative
}

async function readAuditObject(response: Response): Promise<Record<string, unknown>> {
  const contentType = (response.headers.get("content-type") || "").toLowerCase()
  let text = ""
  try {
    text = await response.text()
  } catch {
    text = ""
  }
  const preview = text.replace(/\s+/g, " ").trim().slice(0, 140)
  if (!contentType.includes("application/json")) {
    throw new AuditApiError(
      response.status || 502,
      "invalid_response",
      `Audit service returned a non-JSON response (HTTP ${response.status}).${preview ? ` ${preview}` : ""}`,
    )
  }
  let parsed: unknown
  try {
    parsed = text.trim().length > 0 ? JSON.parse(text) : null
  } catch {
    throw new AuditApiError(
      response.status || 502,
      "invalid_json",
      `Audit service returned invalid JSON (HTTP ${response.status}).${preview ? ` ${preview}` : ""}`,
    )
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuditApiError(
      response.status || 502,
      "invalid_response",
      `Audit service returned an unexpected response (HTTP ${response.status}).`,
    )
  }
  return parsed as Record<string, unknown>
}

async function auditFetch(url: string, init?: RequestInit & { signal?: AbortSignal }) {
  let response: Response
  try {
    response = await fetch(url, {
      credentials: "include",
      ...init,
      headers: {
        ...AUDIT_HEADERS,
        ...(init?.headers ?? {}),
      },
    })
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "Network request failed"
    throw new AuditApiError(0, "network_error", `Unable to reach the OpenBio audit service: ${message}`)
  }
  if (!response.ok) {
    let body: Record<string, unknown> | undefined
    const contentType = (response.headers.get("content-type") || "").toLowerCase()
    if (contentType.includes("application/json")) {
      try {
        const parsed: unknown = JSON.parse(await response.text())
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
      } catch {
        body = undefined
      }
    } else {
      try {
        await response.text()
      } catch {
        // Ignore unreadable error bodies.
      }
    }
    const code = typeof body?.error === "string" ? body.error : `http_${response.status}`
    const message =
      typeof body?.message === "string"
        ? body.message
        : response.statusText || `Audit request failed (${response.status})`
    throw new AuditApiError(response.status, code, message)
  }
  return await readAuditObject(response)
}

export async function listAuditEntries(directory: string, signal?: AbortSignal): Promise<AuditListResponse> {
  const data = await auditFetch(auditApiUrl("/list", { directory }), {
    method: "GET",
    signal,
  })
  if (!Array.isArray(data.entries) || !data.integrity || typeof data.integrity !== "object") {
    throw new AuditApiError(502, "invalid_response", "Audit service returned a malformed audit list response.")
  }
  return {
    directory: typeof data.directory === "string" ? data.directory : directory,
    entries: data.entries as AuditEntry[],
    integrity: data.integrity as AuditIntegrity,
  }
}

export async function recordAuditEntry(
  payload: AuditRecordPayload,
  signal?: AbortSignal,
): Promise<AuditRecordResponse> {
  const data = await auditFetch(auditApiUrl("/record"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  })
  if (typeof data.recorded !== "boolean" || !data.integrity || typeof data.integrity !== "object") {
    throw new AuditApiError(502, "invalid_response", "Audit service returned a malformed audit record response.")
  }
  return data as unknown as AuditRecordResponse
}

export async function captureAuditTurnSnapshot(
  payload: { directory: string; sessionId: string; turnId: string },
  signal?: AbortSignal,
): Promise<AuditSnapshotResponse> {
  const data = await auditFetch(auditApiUrl("/snapshot"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  })
  if (data.ok !== true) {
    throw new AuditApiError(502, "invalid_response", "Audit service returned a malformed snapshot response.")
  }
  return data as unknown as AuditSnapshotResponse
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function extractAuditReasonAndReviewers(userMessageText: string): {
  reasonForChange: string
  reviewedBy: string[]
} {
  let text = typeof userMessageText === "string" ? userMessageText : ""
  const consult = parseVirtualTeamConsultMessage(text)
  if (consult) text = consult.body
  const doc = parseDocContextMessage(text)
  if (doc) text = doc.userText
  text = stripOpenDocDirectives(text)

  const isPlanHandoff = /^\s*Execute the following plan from Plan mode:/i.test(text)
  const cleaned = text
    .replace(/\[\[\s*OPEN_DOC\s*:[^\]\r\n]*?\]\]/gi, "")
    .replace(/\[\[\s*OPENBIO_DOC_CONTEXT\s*:[\s\S]*?\]\]/gi, "")
    .replace(/^\s*Execute the following plan from Plan mode:\s*/i, "")
    .replace(/^\s*Review what Agent completed\s*/i, "")
    .replace(/^\s*Files modified:\s*(?:\n|$)/i, "")
    .replace(/^\s*Please check for gaps, inconsistencies, or next steps:\s*/i, "")
    .replace(
      /^\s*Please confirm briefly whether everything looks right, or flag any substantive gaps or inconsistencies:\s*/i,
      "",
    )
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  const reasonForChange = (cleaned || "Agent workspace edit").slice(0, 800)
  const matches: Array<{ index: number; label: string }> = []
  for (const member of VIRTUAL_TEAM_MEMBERS) {
    const names = new Set([member.name, member.shortName].filter((value) => value.trim().length > 0))
    for (const name of names) {
      const pattern = new RegExp(`\\b${escapeRegExp(name)}\\s*\\(([^)]+)\\)`, "gi")
      let match: RegExpExecArray | null
      while ((match = pattern.exec(cleaned)) !== null) {
        const role = (match[1] ?? "").replace(/\s+/g, " ").trim()
        if (!role) continue
        matches.push({ index: match.index, label: `${member.name} (${role})` })
      }
    }
  }
  matches.sort((a, b) => a.index - b.index || a.label.localeCompare(b.label))
  const reviewedBy: string[] = []
  const seen = new Set<string>()
  if (isPlanHandoff) {
    reviewedBy.push("Elena (Project Director)")
    seen.add("elena (project director)")
  }
  for (const item of matches) {
    const key = item.label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    reviewedBy.push(item.label)
  }
  return { reasonForChange, reviewedBy }
}

export type AuditTrackerClaimInput = {
  sessionID: string
  messageID: string
  turnID?: string
  completed: boolean
  agent?: string
  mode?: "agent" | "plan" | "chat"
}

export function createAuditRecordTracker() {
  const primed = new Set<string>()
  const historical = new Map<string, Set<string>>()
  const claimed = new Map<string, Set<string>>()
  const claimedTurns = new Map<string, Set<string>>()

  const ensure = (sessionID: string) => {
    if (!primed.has(sessionID)) {
      primed.add(sessionID)
      historical.set(sessionID, new Set())
    }
    return historical.get(sessionID)!
  }

  return {
    prime(sessionID: string, messages: readonly (string | { id: string })[]) {
      if (!sessionID || primed.has(sessionID)) return
      primed.add(sessionID)
      historical.set(
        sessionID,
        new Set(messages.map((message) => (typeof message === "string" ? message : message.id))),
      )
    },
    isPrimed(sessionID: string) {
      return primed.has(sessionID)
    },
    isHistorical(sessionID: string, messageID: string) {
      return historical.get(sessionID)?.has(messageID) ?? false
    },
    ignore(sessionID: string, messageID: string) {
      if (!sessionID || !messageID) return
      ensure(sessionID).add(messageID)
    },
    claim(input: AuditTrackerClaimInput): boolean {
      if (!input.sessionID || !input.messageID || !input.completed) return false
      if (input.mode === "plan" || input.mode === "chat") return false
      if (input.agent && input.agent !== "build") return false
      if (!input.agent && input.mode && input.mode !== "agent") return false
      const seen = ensure(input.sessionID)
      if (seen.has(input.messageID)) return false
      const already = claimed.get(input.sessionID) ?? new Set<string>()
      if (already.has(input.messageID)) return false
      const turnKey = input.turnID?.trim()
      const turns = claimedTurns.get(input.sessionID) ?? new Set<string>()
      if (turnKey && turns.has(turnKey)) return false
      already.add(input.messageID)
      if (turnKey) turns.add(turnKey)
      claimed.set(input.sessionID, already)
      claimedTurns.set(input.sessionID, turns)
      return true
    },
    reset(sessionID?: string) {
      if (sessionID) {
        primed.delete(sessionID)
        historical.delete(sessionID)
        claimed.delete(sessionID)
        claimedTurns.delete(sessionID)
        return
      }
      primed.clear()
      historical.clear()
      claimed.clear()
      claimedTurns.clear()
    },
  }
}

export function listAuditDocumentPaths(entries: readonly AuditEntry[]): string[] {
  const seen = new Set<string>()
  const paths: string[] = []
  for (const entry of entries) {
    for (const change of entry.changes) {
      const path = change.path?.trim()
      if (!path) continue
      const key = path.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      paths.push(path)
    }
  }
  return paths.sort((a, b) => a.localeCompare(b))
}

export function filterAuditEntriesByDocument(
  entries: readonly AuditEntry[],
  documentPath: string,
): AuditEntry[] {
  const selected = documentPath.trim().toLowerCase()
  if (!selected) return [...entries]
  return entries.filter((entry) =>
    entry.changes.some((change) => change.path.trim().toLowerCase() === selected),
  )
}

function tableCell(value: string) {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim()
}

function codeFence(value: string) {
  const text = value.replace(/\r\n?/g, "\n")
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length))
  const fence = "`".repeat(longest + 1)
  return `${fence}diff\n${text}\n${fence}`
}

export function formatAuditReportMarkdown(
  entries: readonly AuditEntry[],
  integrity: AuditIntegrity,
  projectLabel: string,
): string {
  const lines: string[] = []
  lines.push("# 21 CFR Part 11–Style Edit Audit Trail Report")
  lines.push("")
  lines.push(`- **Project:** ${tableCell(projectLabel || "Project")}`)
  lines.push(`- **Chain Integrity:** ${integrity.valid ? "Chain Verified" : "Chain Integrity Warning"}`)
  lines.push(`- **Entries Checked:** ${integrity.checkedCount}`)
  if (!integrity.valid && integrity.brokenAtSequence !== undefined) {
    lines.push(`- **Broken at Sequence:** #${integrity.brokenAtSequence}`)
  }
  if (!integrity.valid && integrity.reason) {
    lines.push(`- **Integrity Detail:** ${tableCell(integrity.reason)}`)
  }
  lines.push("")
  lines.push("## Summary")
  lines.push("")
  lines.push("| Sequence | UTC Timestamp | Approved By | Executed By | Reviewed By | Reason for Change | Files |")
  lines.push("| --- | --- | --- | --- | --- | --- | --- |")
  for (const entry of entries) {
    lines.push(
      `| #${entry.sequence} | ${tableCell(entry.timestampUtc)} | ${tableCell(entry.approvedBy)} | ${tableCell(entry.executedBy)} | ${tableCell(entry.reviewedBy.join(", ") || "—")} | ${tableCell(entry.reasonForChange)} | ${tableCell(entry.changes.map((change) => change.path).join(", "))} |`,
    )
  }
  lines.push("")
  lines.push("## Entries")
  for (const entry of entries) {
    lines.push("")
    lines.push(`### Entry #${entry.sequence} — ${entry.timestampUtc}`)
    lines.push("")
    lines.push(`- **Entry ID:** ${entry.id}`)
    lines.push(`- **Timestamp (UTC):** ${entry.timestampUtc}`)
    lines.push(`- **Approved By:** ${entry.approvedBy}`)
    lines.push(`- **Executed By:** ${entry.executedBy}`)
    lines.push(`- **Reviewed By:** ${entry.reviewedBy.length > 0 ? entry.reviewedBy.join(", ") : "—"}`)
    lines.push(`- **Reason for Change:** ${entry.reasonForChange}`)
    lines.push(`- **Previous Entry Hash:** ${entry.prevEntryHash}`)
    lines.push(`- **Entry Hash:** ${entry.entryHash}`)
    lines.push("")
    lines.push("#### Modified Files")
    for (const change of entry.changes) {
      lines.push("")
      lines.push(
        `- **${change.path}** (${change.status}) \`+${change.additions} / -${change.deletions}\``,
      )
      lines.push(`  - Before SHA-256: ${change.beforeSha256}`)
      lines.push(`  - After SHA-256: ${change.afterSha256}`)
      if (change.diff) {
        lines.push("")
        lines.push(codeFence(change.diff))
      }
    }
  }
  lines.push("")
  return lines.join("\n")
}

function csvField(value: string | number): string {
  const text = String(value)
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

export function formatAuditLedgerCsv(entries: readonly AuditEntry[]): string {
  const header = [
    "sequence",
    "timestamp_utc",
    "approved_by",
    "executed_by",
    "reviewed_by",
    "reason_for_change",
    "files",
    "sha256_hashes",
    "entry_hash",
  ]
  const rows = entries.map((entry) =>
    [
      entry.sequence,
      entry.timestampUtc,
      entry.approvedBy,
      entry.executedBy,
      entry.reviewedBy.join("; "),
      entry.reasonForChange,
      entry.changes.map((change) => change.path).join("; "),
      entry.changes.map((change) => `${change.beforeSha256}->${change.afterSha256}`).join("; "),
      entry.entryHash,
    ]
      .map(csvField)
      .join(","),
  )
  return [header.join(","), ...rows].join("\n")
}
