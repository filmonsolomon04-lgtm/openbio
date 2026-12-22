export type WorkspaceDocKind = "markdown" | "pdf" | "text" | "image"

export type WorkspaceDocEntry = {
  path: string
  name: string
  ext: string
  kind: WorkspaceDocKind
  size: number
  mtimeMs: number
}

export type WorkspaceDocListResponse = {
  ok?: boolean
  directory: string
  files: WorkspaceDocEntry[]
  truncated: boolean
}

export type WorkspaceDocReadResponse = {
  ok?: boolean
  path: string
  content: string
  mtimeMs: number
  size: number
  kind: WorkspaceDocKind
}

export type WorkspaceDocWriteInput = {
  directory: string
  path: string
  content: string
  expectedMtimeMs?: number
  force?: boolean
}

export type WorkspaceDocWriteResponse = {
  ok?: boolean
  path: string
  mtimeMs: number
  size: number
}

export type WorkspaceRawBlob = {
  blobUrl: string
  mimeType: string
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

export async function listWorkspaceDocs(directory: string, signal?: AbortSignal): Promise<WorkspaceDocListResponse> {
  const response = await docFetch(`${DOC_API_BASE}/list?${query({ directory })}`, {
    method: "GET",
    signal,
  })
  return (await response.json()) as WorkspaceDocListResponse
}

export async function readWorkspaceDoc(
  directory: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<WorkspaceDocReadResponse> {
  const response = await docFetch(`${DOC_API_BASE}/read?${query({ directory, path: relPath })}`, {
    method: "GET",
    signal,
  })
  return (await response.json()) as WorkspaceDocReadResponse
}

export async function writeWorkspaceDoc(input: WorkspaceDocWriteInput): Promise<WorkspaceDocWriteResponse> {
  const response = await docFetch(`${DOC_API_BASE}/write`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
  return (await response.json()) as WorkspaceDocWriteResponse
}

export async function fetchWorkspaceRawBlob(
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
  const mimeType = response.headers.get("content-type") || blob.type || "application/octet-stream"
  return {
    blobUrl,
    mimeType,
    revoke: () => URL.revokeObjectURL(blobUrl),
  }
}

const COMPANION_EXTENSIONS = [".md", ".markdown", ".json", ".tex", ".txt"] as const

function normalizePath(value: string) {
  return value.replace(/\\/g, "/").replace(/^\.?\//, "")
}

function splitPath(value: string) {
  const normalized = normalizePath(value)
  const index = normalized.lastIndexOf("/")
  if (index < 0) return { folder: "", name: normalized }
  return { folder: normalized.slice(0, index), name: normalized.slice(index + 1) }
}

function fileStem(name: string) {
  const index = name.lastIndexOf(".")
  return (index > 0 ? name.slice(0, index) : name).toLowerCase()
}

function companionRank(path: string) {
  const lower = path.toLowerCase()
  const index = COMPANION_EXTENSIONS.findIndex((ext) => lower.endsWith(ext))
  return index < 0 ? Number.MAX_SAFE_INTEGER : index
}

export function findCompanionSourceFile(
  pdfPath: string,
  files: readonly WorkspaceDocEntry[],
): WorkspaceDocEntry | undefined {
  if (!pdfPath || !pdfPath.toLowerCase().endsWith(".pdf")) return undefined
  const target = splitPath(pdfPath)
  const stem = fileStem(target.name)
  if (!stem) return undefined

  const candidates = files.filter((entry) => {
    const rank = companionRank(entry.path)
    if (rank === Number.MAX_SAFE_INTEGER) return false
    const candidate = splitPath(entry.path)
    return fileStem(candidate.name) === stem
  })
  if (candidates.length === 0) return undefined

  const sameFolder = candidates
    .filter((entry) => splitPath(entry.path).folder.toLowerCase() === target.folder.toLowerCase())
    .sort((a, b) => companionRank(a.path) - companionRank(b.path) || (a.path < b.path ? -1 : 1))
  if (sameFolder.length > 0) return sameFolder[0]

  const ranked = [...candidates].sort(
    (a, b) => companionRank(a.path) - companionRank(b.path) || (a.path < b.path ? -1 : 1),
  )
  return ranked.length === 1 ? ranked[0] : undefined
}

export const DOC_PROMPT_SELECTION_LIMIT = 4000
const SELECTION_TRUNCATION_MARKER = "\n[…selection truncated at 4000 characters]"

function cleanSelection(selection?: string) {
  if (!selection) return ""
  const trimmed = selection.trim()
  if (!trimmed) return ""
  if (trimmed.length <= DOC_PROMPT_SELECTION_LIMIT) return trimmed
  return `${trimmed.slice(0, DOC_PROMPT_SELECTION_LIMIT).trimEnd()}${SELECTION_TRUNCATION_MARKER}`
}

function selectionSection(selection: string) {
  if (!selection) return ""
  return `\n\nUser-selected passage:\n"""\n${selection}\n"""\n`
}

export function formatDocPromptBridge(input: {
  action: "plan" | "agent"
  path: string
  kind: WorkspaceDocKind
  companionSourcePath?: string
  selection?: string
}) {
  const selection = cleanSelection(input.selection)
  const reference = `@${input.path}`

  if (input.action === "plan") {
    const companion = input.kind === "pdf" && input.companionSourcePath ? input.companionSourcePath : undefined
    const sourceNote = companion
      ? ` The PDF appears to be generated from source file @${companion}; review the source for editable changes.`
      : ""
    return `Review ${reference} in Plan mode and identify gaps, inconsistencies, and next steps.${sourceNote}${selectionSection(selection)}`
  }

  if (input.kind === "pdf") {
    if (input.companionSourcePath) {
      return `Read and edit the source file @${input.companionSourcePath} that generates the PDF ${input.path}. Update the source file @${input.companionSourcePath} and do not overwrite or edit the binary PDF ${input.path} directly.${selectionSection(selection)}`
    }
    const draftPath = input.path.replace(/\.pdf$/i, ".md")
    return `The file ${input.path} is a binary PDF, so do not overwrite or edit the binary PDF directly. Draft the requested revisions and notes in a companion Markdown file such as ${draftPath} instead.${selectionSection(selection)}`
  }

  return `Edit ${reference} according to the following request.${selectionSection(selection)}`
}
