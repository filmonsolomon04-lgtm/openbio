export type WorkspacePdfKind = "pdf"

export type WorkspacePdfEntry = {
  path: string
  name: string
  ext: ".pdf"
  kind: "pdf"
  size: number
  mtimeMs: number
  companionSourcePath?: string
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
  const stripped = text.replace(OPEN_DOC_STRIP_RE, "")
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

export function resolveRequestedPdfPath(
  requestedPath: string,
  pdfFiles: readonly WorkspacePdfEntry[],
): string | undefined {
  const requested = normalizeOpenDocDirectivePath(requestedPath)
  if (!requested) return undefined

  const exact = pdfFiles.find((entry) => entry.path === requested)
  if (exact) return exact.path

  const requestedParts = splitRelativePath(requested)
  const requestedLower = requested.toLowerCase()
  if (!requestedLower.endsWith(".pdf")) {
    const requestedStem = stemOf(requestedParts.name)
    const candidatePath = `${requestedParts.folder ? `${requestedParts.folder}/` : ""}${requestedStem}.pdf`
    const direct = pdfFiles.find((entry) => entry.path.toLowerCase() === candidatePath.toLowerCase())
    if (direct) return direct.path
    const sameFolder = pdfFiles.filter((entry) => {
      const parts = splitRelativePath(entry.path)
      return (
        parts.folder.toLowerCase() === requestedParts.folder.toLowerCase() &&
        stemOf(parts.name) === requestedStem
      )
    })
    if (sameFolder.length === 1) return sameFolder[0]!.path
    const anyFolder = pdfFiles.filter((entry) => stemOf(splitRelativePath(entry.path).name) === requestedStem)
    if (anyFolder.length === 1) return anyFolder[0]!.path
  }

  const requestedName = requestedParts.name.toLowerCase()
  const byBasename = pdfFiles.filter(
    (entry) => splitRelativePath(entry.path).name.toLowerCase() === requestedName,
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
