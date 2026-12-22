import { createSignal } from "solid-js"
import {
  extractAuditReasonAndReviewers,
  listAuditEntries,
  recordAuditEntry,
  type AuditEntry,
  type AuditIntegrity,
  type AuditRecordChangePayload,
  type AuditRecordResponse,
} from "./audit-client"

export type OpenBioAuditMode = "agent" | "plan" | "chat"

export const AUDIT_APPROVER_STORAGE_KEY = "openbio.audit.approver"
export const AUDIT_DEFAULT_APPROVER = "Project Lead"

function readStoredApprover(): string {
  try {
    if (typeof localStorage === "undefined") return AUDIT_DEFAULT_APPROVER
    const stored = localStorage.getItem(AUDIT_APPROVER_STORAGE_KEY)
    return stored && stored.trim().length > 0 ? stored : AUDIT_DEFAULT_APPROVER
  } catch {
    return AUDIT_DEFAULT_APPROVER
  }
}

function persistApprover(value: string) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(AUDIT_APPROVER_STORAGE_KEY, value)
  } catch {
    // Local persistence is best-effort when storage is blocked or full.
  }
}

const [auditMode, setAuditModeSignal] = createSignal<OpenBioAuditMode>("agent")
const [panelOpen, setPanelOpen] = createSignal(false)
const [entries, setEntries] = createSignal<AuditEntry[]>([])
const [integrity, setIntegrity] = createSignal<AuditIntegrity | null>(null)
const [loading, setLoading] = createSignal(false)
const [error, setError] = createSignal<string | null>(null)
const [searchQuery, setSearchQuery] = createSignal("")
const [approverName, setApproverNameSignal] = createSignal(readStoredApprover())
const [activeDirectory, setActiveDirectory] = createSignal("")

export function setAuditMode(mode: OpenBioAuditMode) {
  setAuditModeSignal(mode)
  if (mode === "chat") setPanelOpen(false)
}

export function setApproverName(value: string) {
  setApproverNameSignal(value)
  persistApprover(value)
}

export function openAuditPanel() {
  if (auditMode() === "chat") return
  setPanelOpen(true)
}

export function closeAuditPanel() {
  setPanelOpen(false)
}

export function toggleAuditPanel() {
  if (auditMode() === "chat") return
  setPanelOpen((value) => !value)
}

function errorMessage(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}

export async function refreshAudit(directory: string) {
  if (!directory || auditMode() === "chat") return
  setLoading(true)
  setError(null)
  try {
    const result = await listAuditEntries(directory)
    if (auditMode() === "chat") return
    setEntries(Array.isArray(result.entries) ? result.entries : [])
    setIntegrity(result.integrity ?? { valid: false, checkedCount: 0, reason: "missing_integrity" })
    setActiveDirectory(result.directory || directory)
  } catch (err) {
    if (auditMode() === "chat") return
    setIntegrity(null)
    setError(errorMessage(err))
  } finally {
    if (auditMode() !== "chat") setLoading(false)
  }
}

export type RecordCompletedAgentTurnInput = {
  directory: string
  sessionId: string
  messageId: string
  userMessageText: string
  changes: AuditRecordChangePayload[]
  turnStartedAtMs?: number
  approvedBy?: string
}

export async function recordCompletedAgentTurn(
  input: RecordCompletedAgentTurnInput,
): Promise<AuditRecordResponse | undefined> {
  if (auditMode() === "chat" || !input.directory) return undefined
  const extracted = extractAuditReasonAndReviewers(input.userMessageText)
  const approvedBy = (input.approvedBy ?? approverName()).trim() || AUDIT_DEFAULT_APPROVER
  setError(null)
  const response = await recordAuditEntry({
    directory: input.directory,
    sessionId: input.sessionId,
    messageId: input.messageId,
    approvedBy,
    executedBy: "Agent (build)",
    reviewedBy: extracted.reviewedBy,
    reasonForChange: extracted.reasonForChange || "Agent workspace edit",
    changes: input.changes,
    turnStartedAtMs: input.turnStartedAtMs,
  })
  if (auditMode() !== "chat") await refreshAudit(input.directory)
  return response
}

export function useAuditState() {
  return {
    isOpen: panelOpen,
    open: openAuditPanel,
    close: closeAuditPanel,
    toggle: toggleAuditPanel,
    entries,
    integrity,
    loading,
    error,
    searchQuery,
    setSearchQuery,
    approverName,
    setApproverName,
    activeDirectory,
    refreshAudit,
    recordCompletedAgentTurn,
  }
}

export function useAuditHeaderState() {
  return {
    visible: () => auditMode() !== "chat",
    isOpen: panelOpen,
    toggle: toggleAuditPanel,
  }
}
