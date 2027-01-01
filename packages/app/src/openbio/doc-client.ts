export type WorkspacePdfKind = "pdf"

export type WorkspacePdfEntry = {
  path: string
  name: string
  ext: ".pdf"
  kind: "pdf"
  size: number
  mtimeMs: number
  archived?: boolean
  companionSourcePath?: string
}

const ARCHIVED_DIRECTORY_RE = /^(archive|archived|old|backup|backups|deprecated|superseded)$/i

export function isArchivedDocPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/")
  const segments = normalized.split("/").filter((segment) => segment.length > 0)
  if (segments.length === 0) return false
  return segments.slice(0, -1).some((segment) => ARCHIVED_DIRECTORY_RE.test(segment))
}

export type AttachedPdfContext = {
  pdfPath: string
  name: string
  companionSourcePath?: string
  archived?: boolean
  action: "plan" | "agent"
  activeTab?: string
  openTabs?: string[]
  implicit?: boolean
}

const OPENBIO_DOC_CONTEXT_PREFIX = "[[OPENBIO_DOC_CONTEXT:"
const OPENBIO_DOC_CONTEXT_SEPARATOR = "--- OPENBIO USER MESSAGE ---"
const OPENBIO_DOC_CONTEXT_HEADER_RE = /\[\[\s*OPENBIO_DOC_CONTEXT\s*:\s*([\s\S]*?)\s*\]\]/

function openTabsGuidance(doc: AttachedPdfContext): string {
  const activeTab = doc.activeTab && doc.activeTab !== doc.pdfPath ? doc.activeTab : undefined
  const otherTabs = doc.openTabs?.filter((path) => path && path !== doc.pdfPath && path !== activeTab) ?? []
  const parts: string[] = []
  if (doc.implicit) {
    parts.push(
      `OpenBio hidden open-tabs context: the user currently has PDF tabs open in the split-screen viewer. Active PDF tab: ${doc.pdfPath}.`,
    )
  } else if (activeTab) {
    parts.push(`The currently active PDF tab in the viewer is ${activeTab}.`)
  }
  if (otherTabs.length > 0) parts.push(`Other open PDF tabs: ${otherTabs.join(", ")}.`)
  if (parts.length === 0) return ""
  if (doc.implicit) {
    parts.push(
      "Use this lightweight tab context quietly when relevant, and do not mention internal folder paths or archive-selection logic.",
    )
  } else if (otherTabs.length > 0 || activeTab) {
    parts.push("Use this lightweight tab context quietly when relevant.")
  }
  return parts.join(" ")
}

function docContextGuidance(doc: AttachedPdfContext): string {
  if (doc.implicit) {
    return (
      openTabsGuidance(doc) ||
      `OpenBio hidden open-tabs context: the user is viewing the PDF tab ${doc.pdfPath}.`
    )
  }
  let base: string
  if (doc.action === "plan") {
    if (doc.companionSourcePath) {
      base = `OpenBio hidden document context: the user is referring to the PDF ${doc.pdfPath}. Read the editable source file ${doc.companionSourcePath} instead of the binary PDF, and summarize concise recommended changes without editing files.`
    } else {
      base = `OpenBio hidden document context: the user is referring to the PDF ${doc.pdfPath}. Do not attempt to read the binary PDF directly; propose concise, actionable revisions and checks.`
    }
  } else if (doc.companionSourcePath) {
    base = `OpenBio hidden document context: the user is referring to the PDF ${doc.pdfPath}. Read and edit the source file ${doc.companionSourcePath} instead of the binary PDF, then regenerate ${doc.pdfPath} after source edits. Never overwrite or edit the binary PDF directly.`
  } else {
    const draftPath = doc.pdfPath.replace(/\.pdf$/i, ".md")
    base = `OpenBio hidden document context: the user is referring to the PDF ${doc.pdfPath}, which has no editable source file. Do not overwrite the binary PDF directly; instead propose revisions or draft notes in a new file such as ${draftPath}.`
  }
  const tabs = openTabsGuidance(doc)
  return tabs ? `${base} ${tabs}` : base
}

export function wrapMessageWithDocContext(userText: string, doc: AttachedPdfContext): string {
  const activeTab = doc.activeTab && doc.activeTab !== doc.pdfPath ? doc.activeTab : undefined
  const openTabs = [...new Set((doc.openTabs ?? []).filter((path) => path && path !== doc.pdfPath && path !== activeTab))]
  const compact = {
    pdfPath: doc.pdfPath,
    name: doc.name,
    ...(doc.companionSourcePath ? { companionSourcePath: doc.companionSourcePath } : {}),
    archived: doc.archived === true,
    action: doc.action,
    ...(activeTab ? { activeTab } : {}),
    ...(openTabs.length > 0 ? { openTabs } : {}),
    ...(doc.implicit ? { implicit: true } : {}),
  }
  return [
    `${OPENBIO_DOC_CONTEXT_PREFIX} ${JSON.stringify(compact)}]]`,
    docContextGuidance({ ...doc, activeTab, openTabs }),
    OPENBIO_DOC_CONTEXT_SEPARATOR,
    userText,
  ].join("\n")
}

export function parseDocContextMessage(
  rawText: string,
): { doc: AttachedPdfContext; userText: string } | null {
  if (!rawText) return null
  const header = rawText.match(OPENBIO_DOC_CONTEXT_HEADER_RE)
  if (!header || header.index === undefined) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(header[1] ?? "")
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (typeof record.pdfPath !== "string" || !record.pdfPath.trim()) return null
  if (typeof record.name !== "string" || !record.name.trim()) return null
  const action = record.action === "plan" || record.action === "agent" ? record.action : undefined
  if (!action) return null
  const doc: AttachedPdfContext = {
    pdfPath: record.pdfPath,
    name: record.name,
    action,
    ...(typeof record.companionSourcePath === "string" && record.companionSourcePath
      ? { companionSourcePath: record.companionSourcePath }
      : {}),
    ...(typeof record.archived === "boolean" ? { archived: record.archived } : {}),
    ...(typeof record.activeTab === "string" && record.activeTab ? { activeTab: record.activeTab } : {}),
    ...(Array.isArray(record.openTabs)
      ? {
          openTabs: record.openTabs.filter(
            (item): item is string => typeof item === "string" && item.length > 0,
          ),
        }
      : {}),
    ...(record.implicit === true ? { implicit: true } : {}),
  }
  const afterHeader = rawText.slice(header.index + header[0].length)
  const separatorIndex = afterHeader.indexOf(OPENBIO_DOC_CONTEXT_SEPARATOR)
  if (separatorIndex < 0) return null
  let userText = afterHeader.slice(separatorIndex + OPENBIO_DOC_CONTEXT_SEPARATOR.length)
  if (userText.startsWith("\r\n")) userText = userText.slice(2)
  else if (userText.startsWith("\n")) userText = userText.slice(1)
  return { doc, userText }
}

export type WorkspaceDocEntry = WorkspacePdfEntry

export type WorkspaceDocListResponse = {
  ok?: boolean
  directory: string
  files: WorkspacePdfEntry[]
  truncated: boolean
}

export type WorkspaceRawBlob = {
  blobUrl: string
  mimeType: string
  mtimeMs?: number
  revoke: () => void
}

export class DocApiError extends Error {
  status: number
  code: string
  currentMtimeMs?: number

  constructor(status: number, code: string, message: string, currentMtimeMs?: number) {
    super(message)
    this.name = "DocApiError"
    this.status = status
    this.code = code
    this.currentMtimeMs = currentMtimeMs
  }
}

const DOC_API_BASE = "/api/openbio/doc"
const DOC_HEADERS = { "X-OpenBio-Doc": "1" } as const

function query(input: Record<string, string>) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(input)) params.set(key, value)
  return params.toString()
}

async function docFetch(input: string, init?: RequestInit & { signal?: AbortSignal }) {
  const response = await fetch(input, {
    credentials: "include",
    ...init,
    headers: {
      ...DOC_HEADERS,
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
      : response.statusText || `Document request failed (${response.status})`
  const currentMtimeMs = typeof body?.currentMtimeMs === "number" ? body.currentMtimeMs : undefined
  throw new DocApiError(response.status, code, message, currentMtimeMs)
}

export async function listWorkspacePdfs(
  directory: string,
  signal?: AbortSignal,
): Promise<WorkspaceDocListResponse> {
  const response = await docFetch(`${DOC_API_BASE}/list?${query({ directory })}`, {
    method: "GET",
    signal,
  })
  return (await response.json()) as WorkspaceDocListResponse
}

export async function fetchWorkspacePdfBlob(
  directory: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<WorkspaceRawBlob> {
  const response = await docFetch(`${DOC_API_BASE}/raw?${query({ directory, path: relPath })}`, {
    method: "GET",
    signal,
  })
  const blob = await response.blob()
  const blobUrl = URL.createObjectURL(blob)
  const mimeType = response.headers.get("content-type") || blob.type || "application/pdf"
  const mtimeHeader = response.headers.get("x-openbio-doc-mtime")
  const parsedMtime = mtimeHeader === null ? undefined : Number(mtimeHeader)
  const mtimeMs = typeof parsedMtime === "number" && Number.isFinite(parsedMtime) ? parsedMtime : undefined
  return {
    blobUrl,
    mimeType,
    mtimeMs,
    revoke: () => URL.revokeObjectURL(blobUrl),
  }
}

export function formatPdfPromptBridge(input: {
  action: "plan" | "agent"
  pdfPath: string
  companionSourcePath?: string
}) {
  const companion = input.companionSourcePath
  if (input.action === "plan") {
    if (companion) {
      return `Suggest edits in Plan mode for @${input.pdfPath}. Source file: @${companion}. Read the source file for review instead of the binary PDF, and summarize concise recommended changes.`
    }
    return `Suggest edits in Plan mode for @${input.pdfPath}. Do not attempt to read the binary PDF directly; propose concise, actionable revisions and checks.`
  }

  if (companion) {
    return `Read and edit the source file @${companion} that generates the PDF ${input.pdfPath}, then recompile ${input.pdfPath}. Never overwrite or edit the binary .pdf directly.`
  }

  const draftPath = input.pdfPath.replace(/\.pdf$/i, ".md")
  return `The PDF ${input.pdfPath} has no editable source file. Do not overwrite the immutable binary .pdf directly; instead draft the requested revisions and notes in a new file such as ${draftPath}.`
}

const OPEN_DOC_DIRECTIVE_RE = /\[\[\s*OPEN_DOC\s*:\s*([^\]\r\n]*?)\s*\]\]/gi
const OPEN_DOC_STRIP_RE = /\[\[\s*OPEN_DOC\s*:[^\]\r\n]*?\]\]/gi
export const READY_FOR_AGENT_MARKER = "[[READY_FOR_AGENT]]"
const READY_FOR_AGENT_RE = /\[\s*\[\s*READY_FOR_AGENT\s*\]\s*\]/gi
export const OPEN_AUDIT_MARKER = "[[OPEN_AUDIT]]"
const OPEN_AUDIT_RE = /\[\s*\[\s*OPEN_AUDIT\s*\]\s*\]/gi
export const WRAP_UP_PLAN_MARKER = "[[WRAP_UP_PLAN]]"
const WRAP_UP_PLAN_RE = /\[\s*\[\s*WRAP_UP_PLAN\s*\]\s*\]/gi

export function hasOpenAuditMarker(text: string): boolean {
  if (!text) return false
  OPEN_AUDIT_RE.lastIndex = 0
  return OPEN_AUDIT_RE.test(text)
}

export function stripOpenAuditMarker(text: string): string {
  if (!text) return ""
  return text.replace(OPEN_AUDIT_RE, "")
}

export function hasReadyForAgentMarker(text: string): boolean {
  if (!text) return false
  READY_FOR_AGENT_RE.lastIndex = 0
  return READY_FOR_AGENT_RE.test(text)
}

export function stripReadyForAgentMarker(text: string): string {
  if (!text) return ""
  return text.replace(READY_FOR_AGENT_RE, "")
}

export function normalizeOpenDocDirectivePath(raw: string): string | undefined {
  let value = raw.trim()
  if (!value || value.includes("\0")) return undefined
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith("`") && value.endsWith("`"))
  ) {
    value = value.slice(1, -1).trim()
  }
  if (!value || value.includes("\0")) return undefined
  if (value.startsWith("/") || value.startsWith("\\")) return undefined
  if (/^https?:\/\//i.test(value)) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return undefined
  if (/^[a-zA-Z]:[\\/]/.test(value)) return undefined
  value = value.replace(/\\/g, "/").replace(/^\.\//, "")
  const segments = value.split("/")
  if (segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git")) return undefined
  const normalized = segments.filter((segment) => segment.length > 0).join("/")
  if (!normalized) return undefined
  return normalized
}

export function extractOpenDocDirectives(text: string): string[] {
  if (!text) return []
  const paths: string[] = []
  OPEN_DOC_DIRECTIVE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = OPEN_DOC_DIRECTIVE_RE.exec(text)) !== null) {
    const path = normalizeOpenDocDirectivePath(match[1] ?? "")
    if (path) paths.push(path)
  }
  return paths
}

export function stripOpenDocDirectives(text: string): string {
  if (!text) return ""
  const docContext = parseDocContextMessage(text)
  if (docContext) return stripOpenAuditMarker(stripReadyForAgentMarker(docContext.userText)).replace(WRAP_UP_PLAN_RE, "").trim()
  let working = text
  const header = working.match(OPENBIO_DOC_CONTEXT_HEADER_RE)
  if (header && header.index !== undefined) {
    const after = working.slice(header.index + header[0].length)
    const separatorIndex = after.indexOf(OPENBIO_DOC_CONTEXT_SEPARATOR)
    if (separatorIndex < 0) {
      working = working.slice(0, header.index) + after
    } else {
      let user = after.slice(separatorIndex + OPENBIO_DOC_CONTEXT_SEPARATOR.length)
      if (user.startsWith("\r\n")) user = user.slice(2)
      else if (user.startsWith("\n")) user = user.slice(1)
      working = working.slice(0, header.index) + user
    }
  }
  const stripped = working
    .replace(OPEN_DOC_STRIP_RE, "")
    .replace(READY_FOR_AGENT_RE, "")
    .replace(OPEN_AUDIT_RE, "")
    .replace(WRAP_UP_PLAN_RE, "")
  return stripped
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function splitRelativePath(value: string) {
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "")
  const index = normalized.lastIndexOf("/")
  if (index < 0) return { folder: "", name: normalized }
  return { folder: normalized.slice(0, index), name: normalized.slice(index + 1) }
}

function stemOf(name: string) {
  const dot = name.lastIndexOf(".")
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase()
}

function entryIsArchived(entry: WorkspacePdfEntry) {
  return entry.archived === true || isArchivedDocPath(entry.path)
}

function preferActive(entries: readonly WorkspacePdfEntry[]) {
  if (entries.length <= 1) return [...entries]
  const active = entries.filter((entry) => !entryIsArchived(entry))
  return active.length > 0 ? active : [...entries]
}

export function resolveRequestedPdfPath(
  requestedPath: string,
  pdfFiles: readonly WorkspacePdfEntry[],
): string | undefined {
  const requested = normalizeOpenDocDirectivePath(requestedPath)
  if (!requested) return undefined

  const requestedLower = requested.toLowerCase()
  const exact =
    pdfFiles.find((entry) => entry.path === requested) ??
    pdfFiles.find((entry) => entry.path.toLowerCase() === requestedLower)
  if (exact) return exact.path

  const requestedParts = splitRelativePath(requested)
  if (!requestedLower.endsWith(".pdf")) {
    const requestedStem = stemOf(requestedParts.name)
    const candidatePath = `${requestedParts.folder ? `${requestedParts.folder}/` : ""}${requestedStem}.pdf`
    const candidateLower = candidatePath.toLowerCase()
    const direct =
      pdfFiles.find((entry) => entry.path === candidatePath) ??
      pdfFiles.find((entry) => entry.path.toLowerCase() === candidateLower)
    if (direct) return direct.path
    const sameFolder = preferActive(
      pdfFiles.filter((entry) => {
        const parts = splitRelativePath(entry.path)
        return (
          parts.folder.toLowerCase() === requestedParts.folder.toLowerCase() &&
          stemOf(parts.name) === requestedStem
        )
      }),
    )
    if (sameFolder.length === 1) return sameFolder[0]!.path
    const anyFolder = preferActive(
      pdfFiles.filter((entry) => stemOf(splitRelativePath(entry.path).name) === requestedStem),
    )
    if (anyFolder.length === 1) return anyFolder[0]!.path
  }

  const requestedName = requestedParts.name.toLowerCase()
  const byBasename = preferActive(
    pdfFiles.filter((entry) => splitRelativePath(entry.path).name.toLowerCase() === requestedName),
  )
  return byBasename.length === 1 ? byBasename[0]!.path : undefined
}

export type AutoOpenDocMode = "agent" | "plan" | "chat"

export type AutoOpenDocClaimInput = {
  sessionID: string
  messageID: string
  completed: boolean
  text: string
  mode?: AutoOpenDocMode
}

export function createAutoOpenDocTracker() {
  const primed = new Set<string>()
  const historical = new Map<string, Set<string>>()
  const claimed = new Map<string, Set<string>>()
  const lastOpened = new Map<string, string>()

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
    claim(input: AutoOpenDocClaimInput): boolean {
      if (!input.sessionID || !input.messageID || !input.completed) return false
      const seen = ensure(input.sessionID)
      if (input.mode === "chat") {
        seen.add(input.messageID)
        return false
      }
      if (seen.has(input.messageID)) return false
      const already = claimed.get(input.sessionID) ?? new Set<string>()
      if (already.has(input.messageID)) return false
      const directives = extractOpenDocDirectives(input.text)
      if (directives.length === 0) return false
      already.add(input.messageID)
      claimed.set(input.sessionID, already)
      lastOpened.set(input.sessionID, directives[0]!)
      return true
    },
    lastOpened(sessionID: string) {
      return lastOpened.get(sessionID) ?? null
    },
    reset(sessionID?: string) {
      if (sessionID) {
        primed.delete(sessionID)
        historical.delete(sessionID)
        claimed.delete(sessionID)
        lastOpened.delete(sessionID)
        return
      }
      primed.clear()
      historical.clear()
      claimed.clear()
      lastOpened.clear()
    },
  }
}
