import { parseDocContextMessage, stripOpenDocDirectives } from "./doc-client"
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

const AUDIT_API_BASE = "/api/openbio/audit"
const AUDIT_HEADERS = { "X-OpenBio-Audit": "1" } as const

async function auditFetch(input: string, init?: RequestInit & { signal?: AbortSignal }) {
  const response = await fetch(input, {
    credentials: "include",
    ...init,
    headers: {
      ...AUDIT_HEADERS,
      ...(init?.headers ?? {}),
    },
  })
  if (response.ok) return response
  let body: Record<string, unknown> | undefined
  try {
    const parsed: unknown = await response.json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch {
    body = undefined
  }
  const code = typeof body?.error === "string" ? body.error : `http_${response.status}`
  const message =
    typeof body?.message === "string"
      ? body.message
      : response.statusText || `Audit request failed (${response.status})`
  throw new AuditApiError(response.status, code, message)
}

export async function listAuditEntries(directory: string, signal?: AbortSignal): Promise<AuditListResponse> {
  const params = new URLSearchParams({ directory })
  const response = await auditFetch(`${AUDIT_API_BASE}/list?${params.toString()}`, {
    method: "GET",
    signal,
  })
  return (await response.json()) as AuditListResponse
}

export async function recordAuditEntry(
  payload: AuditRecordPayload,
  signal?: AbortSignal,
): Promise<AuditRecordResponse> {
  const response = await auditFetch(`${AUDIT_API_BASE}/record`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  })
  return (await response.json()) as AuditRecordResponse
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

  const cleaned = text
    .replace(/\[\[\s*OPEN_DOC\s*:[^\]\r\n]*?\]\]/gi, "")
    .replace(/\[\[\s*OPENBIO_DOC_CONTEXT\s*:[\s\S]*?\]\]/gi, "")
    .replace(/^\s*Execute the following plan from Plan mode:\s*/i, "")
    .replace(/^\s*Review what Agent completed\s*/i, "")
    .replace(/^\s*Files modified:\s*(?:\n|$)/i, "")
    .replace(/^\s*Please check for gaps, inconsistencies, or next steps:\s*/i, "")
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
  completed: boolean
  agent?: string
  mode?: "agent" | "plan" | "chat"
}

export function createAuditRecordTracker() {
  const primed = new Set<string>()
  const historical = new Map<string, Set<string>>()
  const claimed = new Map<string, Set<string>>()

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
      already.add(input.messageID)
      claimed.set(input.sessionID, already)
      return true
    },
    reset(sessionID?: string) {
      if (sessionID) {
        primed.delete(sessionID)
        historical.delete(sessionID)
        claimed.delete(sessionID)
        return
      }
      primed.clear()
      historical.clear()
      claimed.clear()
    },
  }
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
